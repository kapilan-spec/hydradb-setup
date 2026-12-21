/**
 * PostHog flags and the claimable-setup funnel.
 *
 * The setup tool already names itself on every API request
 * (`X-HydraDB-Client: hydradb-setup/<version>`). The API turns those requests
 * into PostHog events such as `claimable_database_created` and
 * `claimable_database_claimed` (`$lib: posthog-go`, `client_name: hydradb-setup`).
 * This module adds what the API cannot see: flag evaluation, agent connected,
 * first context stored, and first query.
 *
 * Flag evaluation uses PostHog's /decide endpoint with the same public project
 * key the website and docs already ship. A missing flag, a timeout, a network
 * error, or `control` all mean today's behaviour. Events follow the CLI
 * telemetry rules: short timeout, never block the command, never send an
 * email, a claim link, a key, or a database name.
 *
 * Turn sending off with `HYDRADB_TELEMETRY=0` or `DO_NOT_TRACK=1`. Flag
 * evaluation still runs so an experiment assignment stays consistent; only
 * the capture calls are skipped.
 */
import fs from "node:fs";
import path from "node:path";
import { configDir, deviceId, type Env } from "./config";
import { readText, writeAtomic } from "./fsutil";
import type { FetchFn } from "./api";

export const POSTHOG_HOST = "https://us.i.posthog.com";
/** Public project key already embedded on hydradb.com and docs.hydradb.com. */
export const POSTHOG_PROJECT_KEY = "phc_qH6psLVjkWQFAGSmTJoKkpVG9Tj5KUqzULfAn9mYdg79";
export const DECIDE_TIMEOUT_MS = 1500;
export const CAPTURE_TIMEOUT_MS = 1000;

export const FLAG_CLAIM_FLOW = "exp-agent-claim-flow";
export const FLAG_SIGNUP_DOOR = "exp-signup-door";

export const CLAIM_FLOW_VARIANTS = ["control", "email-first", "claim-after-first-query"] as const;
export const SIGNUP_DOOR_VARIANTS = ["control", "free-to-signup", "try-without-account", "mcp-requires-signup"] as const;

export type ClaimFlowVariant = (typeof CLAIM_FLOW_VARIANTS)[number];
export type SignupDoorVariant = (typeof SIGNUP_DOOR_VARIANTS)[number];

export type Experiments = {
  distinctId: string;
  claimFlow: ClaimFlowVariant;
  signupDoor: SignupDoorVariant;
};

export const FUNNEL_EVENTS = {
  agentConnected: "claimable_agent_connected",
  contextStored: "claimable_context_stored",
  firstQuery: "claimable_first_query",
} as const;

type FunnelState = {
  agent_connected?: boolean;
  context_stored?: boolean;
  first_query?: boolean;
};

type Cache = {
  distinct_id: string;
  claim_flow: ClaimFlowVariant;
  signup_door: SignupDoorVariant;
};

const OFF = new Set(["0", "false", "off", "no"]);
const PRIVATE_FIELDS = new Set([
  "token", "apikey", "xapikey", "authorization", "proxyauthorization", "password", "secret",
  "accesstoken", "refreshtoken", "idtoken", "clientsecret", "codeverifier", "email", "claimurl",
]);

let fetchOverride: FetchFn | undefined;

/** Tests stub PostHog without sending the HydraDB API fetch through /decide. */
export function setAnalyticsFetch(fn: FetchFn | undefined): void {
  fetchOverride = fn;
}

export function telemetryDisabled(env: Env): boolean {
  if (env.DO_NOT_TRACK?.trim() === "1") return true;
  return OFF.has(env.HYDRADB_TELEMETRY?.trim().toLowerCase() ?? "");
}

export function posthogKey(env: Env): string {
  const fromEnv = env.POSTHOG_KEY?.trim() || env.POSTHOG_PROJECT_TOKEN?.trim() || env.NEXT_PUBLIC_POSTHOG_TOKEN?.trim();
  return fromEnv?.startsWith("phc_") ? fromEnv : POSTHOG_PROJECT_KEY;
}

function cacheFile(env: Env): string {
  return path.join(configDir(env), "experiments.json");
}

function funnelFile(env: Env): string {
  return path.join(configDir(env), "claimable-funnel.json");
}

function readJson<T>(file: string): T | undefined {
  try {
    const obj = JSON.parse(readText(file) ?? "") as T;
    return obj && typeof obj === "object" ? obj : undefined;
  } catch {
    return undefined;
  }
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeAtomic(file, JSON.stringify(value, null, 2) + "\n", 0o600);
}

function asClaimFlow(v: unknown): ClaimFlowVariant {
  return (CLAIM_FLOW_VARIANTS as readonly string[]).includes(String(v)) ? (v as ClaimFlowVariant) : "control";
}

function asSignupDoor(v: unknown): SignupDoorVariant {
  return (SIGNUP_DOOR_VARIANTS as readonly string[]).includes(String(v)) ? (v as SignupDoorVariant) : "control";
}

function control(distinctId: string): Experiments {
  return { distinctId, claimFlow: "control", signupDoor: "control" };
}

function distinctId(env: Env): string {
  return deviceId(env) ?? "anonymous";
}

function readCache(env: Env, id: string): Experiments | undefined {
  const cached = readJson<Cache>(cacheFile(env));
  if (!cached || cached.distinct_id !== id) return undefined;
  return { distinctId: id, claimFlow: asClaimFlow(cached.claim_flow), signupDoor: asSignupDoor(cached.signup_door) };
}

function writeCache(env: Env, exp: Experiments): void {
  try {
    writeJson(cacheFile(env), { distinct_id: exp.distinctId, claim_flow: exp.claimFlow, signup_door: exp.signupDoor });
  } catch {
    // A cache miss only means the next command asks PostHog again.
  }
}

async function post(url: string, body: unknown, timeoutMs: number, fetchFn: FetchFn): Promise<unknown> {
  const res = await fetchFn(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`posthog ${res.status}`);
  return text ? JSON.parse(text) : null;
}

/**
 * Evaluate the two experiment flags. Missing, unreachable, boolean false, or
 * an unknown variant all become `control`. A previous successful assignment
 * is reused when this call cannot reach PostHog, so a later command does not
 * flip a person back to control.
 */
export async function loadExperiments(env: Env, fetchFn: FetchFn = fetchOverride ?? fetch): Promise<Experiments> {
  const id = distinctId(env);
  const cached = readCache(env, id);
  // Tests and opted-out installs keep today's behaviour and make no PostHog call.
  if (telemetryDisabled(env) && !fetchOverride) return cached ?? control(id);
  try {
    const data = (await post(`${POSTHOG_HOST}/decide?v=3`, { api_key: posthogKey(env), distinct_id: id }, DECIDE_TIMEOUT_MS, fetchFn)) as {
      featureFlags?: Record<string, unknown>;
    } | null;
    const flags = data?.featureFlags ?? {};
    const exp: Experiments = {
      distinctId: id,
      claimFlow: asClaimFlow(flags[FLAG_CLAIM_FLOW]),
      signupDoor: asSignupDoor(flags[FLAG_SIGNUP_DOOR]),
    };
    writeCache(env, exp);
    if (!telemetryDisabled(env)) {
      await captureFlag(env, fetchFn, exp, FLAG_CLAIM_FLOW, flags[FLAG_CLAIM_FLOW], exp.claimFlow);
      await captureFlag(env, fetchFn, exp, FLAG_SIGNUP_DOOR, flags[FLAG_SIGNUP_DOOR], exp.signupDoor);
    }
    return exp;
  } catch {
    return cached ?? control(id);
  }
}

async function captureFlag(env: Env, fetchFn: FetchFn, exp: Experiments, flag: string, raw: unknown, assigned: string): Promise<void> {
  // Only record an exposure when PostHog actually returned this flag.
  if (raw === undefined) return;
  await capture(env, "$feature_flag_called", {
    $feature_flag: flag,
    $feature_flag_response: assigned,
    [`$feature/${flag}`]: assigned,
  }, fetchFn, exp);
}

function sanitize(properties: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(properties)) {
    if (value === undefined) continue;
    if (PRIVATE_FIELDS.has(name.toLowerCase().replace(/[^a-z0-9]/g, ""))) continue;
    clean[name] = value;
  }
  return clean;
}

export function experimentProperties(exp: Experiments): Record<string, string> {
  return {
    exp_agent_claim_flow: exp.claimFlow,
    exp_signup_door: exp.signupDoor,
    [`$feature/${FLAG_CLAIM_FLOW}`]: exp.claimFlow,
    [`$feature/${FLAG_SIGNUP_DOOR}`]: exp.signupDoor,
  };
}

export async function capture(
  env: Env,
  event: string,
  properties: Record<string, unknown>,
  fetchFn: FetchFn = fetchOverride ?? fetch,
  exp?: Experiments,
): Promise<void> {
  if (telemetryDisabled(env)) return;
  const experiments = exp ?? readCache(env, distinctId(env)) ?? control(distinctId(env));
  const payload = {
    api_key: posthogKey(env),
    batch: [
      {
        event,
        distinct_id: experiments.distinctId,
        properties: sanitize({
          $lib: "hydradb-setup",
          $process_person_profile: false,
          $geoip_disable: true,
          schema_version: 1,
          surface: "cli",
          source_surface: "cli",
          client: "cli",
          client_name: "hydradb-setup",
          ...experimentProperties(experiments),
          ...properties,
        }),
      },
    ],
  };
  try {
    await post(`${POSTHOG_HOST}/batch/`, payload, CAPTURE_TIMEOUT_MS, fetchFn);
  } catch {
    // Telemetry never fails the command.
  }
}

function readFunnel(env: Env): Record<string, FunnelState> {
  return readJson<Record<string, FunnelState>>(funnelFile(env)) ?? {};
}

function markFunnel(env: Env, keyId: string, field: keyof FunnelState): boolean {
  const all = readFunnel(env);
  const cur = all[keyId] ?? {};
  if (cur[field]) return false;
  all[keyId] = { ...cur, [field]: true };
  try {
    writeJson(funnelFile(env), all);
  } catch {
    return true;
  }
  return true;
}

export function funnelSeen(env: Env, keyId: string | null | undefined, field: keyof FunnelState): boolean {
  if (!keyId) return false;
  return !!readFunnel(env)[keyId]?.[field];
}

export async function trackOnce(
  env: Env,
  keyId: string | null | undefined,
  field: keyof FunnelState,
  event: string,
  properties: Record<string, unknown>,
  fetchFn?: FetchFn,
  exp?: Experiments,
): Promise<void> {
  if (!keyId) return;
  if (!markFunnel(env, keyId, field)) return;
  await capture(env, event, properties, fetchFn, exp);
}

export function hideClaimLink(exp: Experiments, env: Env, keyId: string | null | undefined): boolean {
  return exp.claimFlow === "claim-after-first-query" && !funnelSeen(env, keyId, "first_query");
}
