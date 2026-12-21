/**
 * `hydradb doctor`: is the key valid, is the database ready, and does a
 * memory survive a store → recall round trip. Errors come back in plain words.
 */
import { BILLING_CODES, explainError, HydraApi, type FetchFn } from "./api";
import { maskKey, type Env } from "./config";
import { resolveCreds } from "./creds";
import { describeClaimable, lookUpClaimable } from "./claimable";
import { FUNNEL_EVENTS, hideClaimLink, loadExperiments, trackOnce, type Experiments } from "./analytics";
import { keyIdOf } from "./config";
import { CLAIM_AFTER_QUERY_HINT } from "./experiments";

export type Check = { name: string; ok: boolean; detail: string };
export type DoctorResult = { ok: boolean; checks: Check[]; round_trip_ms?: number; claim_prompt?: string[] };

export const CHECK_COLLECTION = "hydradb-setup-check";

export async function runDoctor(o: {
  dir: string;
  env: Env;
  fetchFn: FetchFn;
  /** --base-url: outranks HYDRADB_BASE_URL, the folder's settings and the login's. */
  baseFlag?: string;
  /** An agent reads the result first, not the person. */
  viaAgent?: boolean;
  sleep?: (ms: number) => Promise<void>;
  indexTimeoutMs?: number;
  /** How long a database that was just made gets to become ready. */
  readyTimeoutMs?: number;
  now?: () => number;
  experiments?: Experiments;
}): Promise<DoctorResult> {
  const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const checks: Check[] = [];
  const done = (ok: boolean, extra: Partial<DoctorResult> = {}): DoctorResult => ({ ok, checks, ...extra });

  const c = resolveCreds(o.dir, o.env, o.baseFlag);
  if (c.blocked) {
    checks.push({ name: "key", ok: false, detail: c.blocked });
    return done(false);
  }
  if (!c.apiKey) {
    checks.push({ name: "key", ok: false, detail: "No API key found (env, .env.local, .env or ~/.hydradb/config.json). Run `npx -y @hydradb/setup@latest login`." });
    return done(false);
  }
  if (!c.database) {
    checks.push({ name: "database", ok: false, detail: "No database configured. Run `npx -y @hydradb/setup@latest init --database <name>`." });
    return done(false);
  }
  const api = new HydraApi(c.baseUrl, c.apiKey, o.fetchFn);

  const list = await api.listDatabases();
  if (!list.ok) {
    checks.push({ name: "key", ok: false, detail: list.error.explain });
    return done(false);
  }
  checks.push({ name: "key", ok: true, detail: `valid (${maskKey(c.apiKey)}, from ${c.from.apiKey})` });

  const experiments = o.experiments ?? (await loadExperiments(o.env));
  const keyId = keyIdOf(c.apiKey);
  let claimableLive = false;
  if (c.from.apiKey !== "login") {
    const looked = await lookUpClaimable(api, o.env, c.apiKey);
    claimableLive = looked.state === "live" || (looked.state === "unknown" && !!looked.record);
    const hide = hideClaimLink(experiments, o.env, keyId);
    const lines = describeClaimable(looked, o.viaAgent === true, Date.now(), hide);
    if (lines.length) checks.push({ name: "owner", ok: true, detail: lines.join("\n  ") });
  }

  // `init` sends people here right after it made a database, so give it a moment.
  const readyBy = now() + (o.readyTimeoutMs ?? 60_000);
  let st = await api.databaseStatus(c.database);
  while (st.ok && !st.data?.infra?.ready_for_ingestion && now() < readyBy) {
    await sleep(2000);
    st = await api.databaseStatus(c.database);
  }
  if (!st.ok) {
    checks.push({ name: "database", ok: false, detail: `${c.database}: ${st.error.explain}` });
    return done(false);
  }
  if (!st.data?.infra?.ready_for_ingestion) {
    checks.push({ name: "database", ok: false, detail: `${c.database} is still being created. Try again in a minute.` });
    return done(false);
  }
  checks.push({ name: "database", ok: true, detail: `${c.database} is ready` });

  // Store → recall, in a collection of its own so the user's data is untouched.
  const t0 = now();
  const id = "hydradb_setup_check";
  const text = "HydraDB setup check: this memory was stored by `hydradb doctor`.";
  const ing = await api.ingestMemory(c.database, CHECK_COLLECTION, { id, text });
  if (!ing.ok) {
    checks.push({ name: "store", ok: false, detail: ing.error.explain });
    return done(false);
  }
  // A refused item comes back inside a 200: with the starter credit spent, or
  // a daily cap hit, the store is refused per item. Billing codes get the same
  // words as the matching HTTP 402. Stop here rather than wait out the
  // indexing timeout for a memory that was never accepted.
  const item = ing.data?.results?.[0];
  if (item?.error_code && (BILLING_CODES as readonly string[]).includes(item.error_code)) {
    const e = explainError(402, { error: { code: item.error_code, message: item.error ?? undefined, details: item.details } });
    checks.push({ name: "store", ok: false, detail: e.explain });
    return done(false);
  }
  if (item?.status === "failed") {
    checks.push({ name: "store", ok: false, detail: `The memory was refused: ${item.error || item.error_code || "unknown error"}` });
    return done(false);
  }
  const sourceId = item?.id ?? item?.source_id ?? id;
  const deadline = now() + (o.indexTimeoutMs ?? 90_000);
  let indexed = false;
  while (now() < deadline) {
    const s = await api.contextStatus(c.database, CHECK_COLLECTION, sourceId);
    if (!s.ok) {
      checks.push({ name: "store", ok: false, detail: s.error.explain });
      return done(false);
    }
    const status = s.data?.statuses?.[0];
    if (status?.indexing_status === "completed") {
      indexed = true;
      break;
    }
    if (status?.indexing_status === "errored") {
      checks.push({ name: "store", ok: false, detail: `Indexing failed: ${status.error_message || status.error_code || "unknown error"}` });
      return done(false);
    }
    await sleep(2000);
  }
  if (!indexed) {
    checks.push({ name: "store", ok: false, detail: "The memory was accepted but is still indexing. Run doctor again in a minute." });
    return done(false);
  }
  checks.push({ name: "store", ok: true, detail: `memory stored in collection ${CHECK_COLLECTION}` });
  if (claimableLive) {
    await trackOnce(o.env, keyId, "context_stored", FUNNEL_EVENTS.contextStored, { workspace_id: undefined }, undefined, experiments);
  }

  const q = await api.query(c.database, CHECK_COLLECTION, "What did hydradb doctor store?");
  if (!q.ok) {
    checks.push({ name: "recall", ok: false, detail: q.error.explain });
    return done(false);
  }
  const hits = Array.isArray(q.data?.chunks) ? q.data!.chunks!.length : 0;
  const ms = now() - t0;
  if (!hits) {
    checks.push({ name: "recall", ok: false, detail: "The memory was stored but the query found nothing yet. Run doctor again in a minute." });
    return done(false, { round_trip_ms: ms });
  }
  checks.push({ name: "recall", ok: true, detail: `recalled (${hits} result${hits === 1 ? "" : "s"}), round trip ${ms} ms` });
  let claim_prompt: string[] | undefined;
  if (claimableLive) {
    await trackOnce(o.env, keyId, "first_query", FUNNEL_EVENTS.firstQuery, {}, undefined, experiments);
    if (experiments.claimFlow === "claim-after-first-query") {
      const looked = await lookUpClaimable(api, o.env, c.apiKey);
      claim_prompt = [
        "HydraDB answered a query on this claimable database. Claim it to keep it.",
        ...describeClaimable(looked, o.viaAgent === true),
        CLAIM_AFTER_QUERY_HINT,
      ];
    }
  }
  return done(true, { round_trip_ms: ms, claim_prompt });
}

export function formatDoctor(r: DoctorResult): string {
  const lines = r.checks.map((c) => `${c.ok ? "✓" : "✗"} ${c.name}: ${c.detail}`);
  lines.push("", r.ok ? "HydraDB works from this folder." : "Something needs fixing (see above).");
  if (r.claim_prompt?.length) lines.push("", ...r.claim_prompt);
  return lines.join("\n");
}
