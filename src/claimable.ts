/**
 * Claimable databases: made without an account, deleted at a deadline unless a
 * person claims them.
 *
 * The key goes into the folder's env file like any other. The claim link is as
 * good as ownership, so it stays out of the project: it is kept in
 * ~/.hydradb/claimable.json (0600) under the id of the key it belongs to, and
 * the server is asked how the database stands before anything is said about it.
 */
import fs from "node:fs";
import path from "node:path";
import { HydraApi, type ApiError } from "./api";
import { configDir, keyIdOf, type Env } from "./config";
import { readText, writeAtomic } from "./fsutil";

const DAY_MS = 24 * 60 * 60_000;
const CLAIM_COMMAND = "npx -y @hydradb/setup@latest claim";

/** POST /databases/claimable/link. */
export type NewClaimLink = {
  database?: string;
  claim_url?: string;
  expires_at?: string;
  delete_if_empty_at?: string;
  /** The only address that can claim it. Absent: anyone with the link can. */
  claim_email?: string;
  /** Whether the link was sent to claim_email. */
  emailed?: boolean;
  /** For the person, in the same words as the email. */
  message?: string;
};

/** POST /databases/claimable. */
export type CreatedClaimable = NewClaimLink & {
  api_key?: string;
  api_key_id?: string;
  workspace_id?: string;
  limits?: { usage_micros?: number; daily_queries?: number; daily_thinking_queries?: number };
};

/** GET /databases/claimable. */
export type CurrentClaimable = {
  status?: "live" | "claimed" | "expired";
  database?: string;
  expires_at?: string;
  /** Only while nothing was added to it. */
  delete_if_empty_at?: string;
  deleted_empty?: boolean;
  claimed_by?: string;
  /** The only address that can claim it, masked. */
  claim_email?: string;
  documents?: number;
  memories?: number;
};

/** What this computer remembers about one. Never the key. */
export type ClaimableRecord = {
  database: string;
  workspace_id?: string;
  expires_at?: string;
  claim_url?: string;
  /** The only address that can claim it. */
  claim_email?: string;
  /** Set once the server said somebody claimed it. */
  claimed_by?: string;
};

export type Claimable = {
  /** expired: deleted. none: an ordinary key. refused: the key doesn't work. unknown: the server didn't answer. */
  state: "live" | "claimed" | "expired" | "none" | "refused" | "unknown";
  record?: ClaimableRecord;
  documents?: number;
  memories?: number;
  /** When it is deleted if it stays empty. Not kept on this computer: adding content ends it. */
  delete_if_empty_at?: string;
};

function recordsFile(env: Env): string {
  return path.join(configDir(env), "claimable.json");
}

function readRecords(env: Env): Record<string, ClaimableRecord> {
  try {
    const obj = JSON.parse(readText(recordsFile(env)) ?? "{}") as Record<string, ClaimableRecord> | null;
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
  } catch {
    return {};
  }
}

export function claimableRecord(env: Env, apiKey: string | undefined): ClaimableRecord | undefined {
  const id = keyIdOf(apiKey ?? "");
  return id ? readRecords(env)[id] : undefined;
}

export function saveClaimable(env: Env, apiKey: string, rec: ClaimableRecord): void {
  const id = keyIdOf(apiKey);
  if (!id) return;
  fs.mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
  writeAtomic(recordsFile(env), JSON.stringify({ ...readRecords(env), [id]: rec }, null, 2) + "\n", 0o600);
}

/** Throws when a new database's link couldn't be kept here: better before it is made than after. */
export function checkCanSave(env: Env, dir: string): void {
  fs.mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
  for (const d of [configDir(env), dir]) fs.accessSync(d, fs.constants.W_OK);
}

/** How the database behind `apiKey` stands. */
export async function lookUpClaimable(api: HydraApi, env: Env, apiKey: string): Promise<Claimable> {
  const record = claimableRecord(env, apiKey);
  const r = await api.currentClaimable();
  if (!r.ok) {
    if (r.error.code === "CLAIMABLE_DATABASE_EXPIRED") return { state: "expired", record };
    if (r.error.status === 401) return { state: "refused", record };
    // A 404 is an ordinary key, or a server without claimable databases. One
    // this computer made is a claimable one whatever the server answers.
    return { state: r.error.status === 404 && !record ? "none" : "unknown", record };
  }
  const v = r.data;
  if (v?.status !== "live" && v?.status !== "claimed" && v?.status !== "expired") return { state: "unknown", record };
  const now: ClaimableRecord = { ...record, database: v.database ?? record?.database ?? "", expires_at: v.expires_at ?? record?.expires_at };
  // The server masks it, so the one known here reads better.
  if (v.claim_email) now.claim_email = record?.claim_email ?? v.claim_email;
  else delete now.claim_email;
  if (v.status === "claimed") {
    now.claimed_by = v.claimed_by || "its new owner";
    delete now.claim_url;
  }
  if (JSON.stringify(now) !== JSON.stringify(record)) saveClaimable(env, apiKey, now);
  return { state: v.status, record: now, documents: v.documents, memories: v.memories, delete_if_empty_at: v.delete_if_empty_at };
}

export function formatDeadline(iso: string | undefined): string | undefined {
  const d = new Date(iso ?? "");
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toLocaleString("en-US", { weekday: "long", day: "numeric", month: "long", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "12 documents and 3 memories", or nothing when empty or not known. */
function contents(t: Claimable): string {
  return [t.documents ? plural(t.documents, "document", "documents") : "", t.memories ? plural(t.memories, "memory", "memories") : ""].filter(Boolean).join(" and ");
}

/**
 * What to tell the person about it, one sentence a line. Empty for an ordinary
 * database. With `viaAgent` an agent reads it first. Told only to keep the link
 * private, agents hid it from their own user, so it says whose link it is.
 */
export function describeClaimable(t: Claimable, viaAgent: boolean, now = Date.now()): string[] {
  const rec = t.record;
  if (t.state === "claimed") return [`This database now belongs to ${rec?.claimed_by}. It no longer expires, and the key stays the same.`];
  if (!rec || rec.claimed_by || (t.state !== "live" && t.state !== "unknown")) return [];
  const out: string[] = [];
  const when = formatDeadline(rec.expires_at);
  const left = new Date(rec.expires_at ?? "").getTime() - now;
  const inside = contents(t);
  if (!when) out.push("Nobody has claimed this database yet. It is deleted at its deadline unless someone does.");
  else if (left <= 0) out.push(`Nobody claimed this database in time, and it was due to be deleted on ${when}.`);
  else if (left <= DAY_MS) out.push(`LAST DAY: this database is deleted on ${when}${inside ? `, and ${inside} with it` : ""}, unless someone claims it.`);
  else out.push(`Nobody has claimed this database yet. It is deleted on ${when} (${plural(Math.round(left / DAY_MS), "day", "days")} left) unless someone does.`);
  if (left <= 0) return out;
  const emptyWhen = formatDeadline(t.delete_if_empty_at);
  if (emptyWhen) out.push(`It is empty. If nothing is added to it, it is deleted sooner, on ${emptyWhen}.`);
  if (rec.claim_url) {
    const who = rec.claim_email
      ? `Only ${rec.claim_email} can claim it, signed in with that address. Wrong address? \`${CLAIM_COMMAND} --email <address>\` makes a link for another one.`
      : "Anyone who has it can claim the database, so it doesn't belong in code, commits or pull requests.";
    out.push(`To keep it, open this link and sign in: ${rec.claim_url}`, `${viaAgent ? "This link belongs to the user, who may not see this output. " : ""}${who}`);
  }
  else out.push(`To keep it, run \`${CLAIM_COMMAND}\` for a link.`);
  return out;
}

/** For the agent, after a link that anyone can use: how it becomes one person's. */
export const NO_EMAIL_HINT = `No email address was given, so anyone who has this link can claim the database. With the user's own address, \`${CLAIM_COMMAND} --email <address>\` makes a link that only they can use, and emails it to them.`;

/**
 * A link that was just made, in the server's words: the email says the same, so
 * the person recognises it. A server that sent none gets ours.
 */
export function announceClaimLink(message: string | undefined, t: Claimable, viaAgent: boolean): string[] {
  // An agent that ran this without asking for an address can still get one.
  const forOne = viaAgent && t.record?.claim_url && !t.record.claim_email ? [NO_EMAIL_HINT] : [];
  if (!message?.trim()) return [...describeClaimable(t, viaAgent), ...forOne];
  const lines = message.split("\n").filter((line) => line.trim());
  return viaAgent ? ["A message for the user, who may not see this output. Its link belongs to them, not in code, commits or pull requests:", ...lines, ...forOne] : lines;
}

/** "$25.00 of usage, 200 searches a day (20 of them thinking)", from what the server says is included. */
export function describeLimits(l: CreatedClaimable["limits"]): string | undefined {
  const bits: string[] = [];
  if (typeof l?.usage_micros === "number") bits.push(`$${(l.usage_micros / 1e6).toFixed(2)} of usage`);
  if (typeof l?.daily_queries === "number") bits.push(`${l.daily_queries} searches a day${typeof l.daily_thinking_queries === "number" ? ` (${l.daily_thinking_queries} in thinking mode)` : ""}`);
  return bits.length ? bits.join(", ") : undefined;
}

/**
 * Whether this server offers claimable databases. A request with a name no
 * database can have makes nothing: 400 where they exist, 404 where they don't.
 */
export async function claimableOffered(api: HydraApi): Promise<boolean> {
  const r = await api.createClaimable({ database: "?" });
  return !r.ok && r.error.status === 400;
}

/**
 * Why a create failed, in words for the person, and when that ends if the server
 * said so. `sure`: it said no database was made. `signUp`: where to sign up
 * instead of waiting.
 */
export function explainCreateFailure(e: ApiError): { why: string; sure: boolean; signUp?: string } {
  if (e.code === "CLAIMABLE_DATABASES_FULL") {
    const d = e.details ?? {};
    const why =
      d.limit === "device" ? "this computer has made all it can today"
      : d.limit === "network_hour" ? "your network (everyone who shares your IP address) has made all it can in one hour"
      : d.limit === "network_day" ? "your network (everyone who shares your IP address) has made all it can in 24 hours"
      : "none are left for now";
    const when = formatDeadline(typeof d.resets_at === "string" ? d.resets_at : undefined);
    // The one limit the person can lift: they already have an unclaimed one.
    if (d.limit === "email") {
      const one = "this email address already has a claimable database that nobody has claimed, and a person can have one at a time. Claim that one with the link HydraDB emailed to the address (`npx -y @hydradb/setup@latest claim` in its folder makes a new link)";
      return { why: when ? `${one}. Unclaimed, it is deleted on ${when}, and another can be made then` : one, sure: true, signUp: typeof d.sign_up_url === "string" ? d.sign_up_url : undefined };
    }
    return { why: when ? `${why}. The next one can be made on ${when}` : why, sure: true, signUp: typeof d.sign_up_url === "string" ? d.sign_up_url : undefined };
  }
  if (e.status === 429) return { why: "too many requests just now", sure: true };
  if (e.code === "SERVICE_UNAVAILABLE") return { why: "HydraDB couldn't make one", sure: true };
  if (e.status === 404 || e.status === 403) return { why: "this server doesn't offer them", sure: true };
  return { why: "HydraDB didn't confirm that one was made", sure: false };
}

/** `claim`: a new link for the database this key belongs to. The one before it stops working. */
export async function newClaimLink(api: HydraApi, env: Env, apiKey: string, viaAgent: boolean, email?: string): Promise<{ ok: boolean; message: string; claim_url?: string; expires_at?: string; claim_email?: string; emailed?: boolean; claimed_by?: string }> {
  const r = await api.newClaimLink(email);
  if (r.ok && r.data?.claim_url) {
    const rec: ClaimableRecord = { ...claimableRecord(env, apiKey), database: r.data.database ?? "", expires_at: r.data.expires_at, claim_url: r.data.claim_url, claim_email: r.data.claim_email };
    saveClaimable(env, apiKey, rec);
    const lines = announceClaimLink(r.data.message, { state: "live", record: rec, delete_if_empty_at: r.data.delete_if_empty_at }, viaAgent);
    return { ok: true, message: [...lines, "Links made before this one no longer work."].join("\n"), claim_url: rec.claim_url, expires_at: rec.expires_at, claim_email: rec.claim_email, emailed: r.data.emailed };
  }
  if (r.ok) return { ok: false, message: "HydraDB sent no link. Run the command again." };
  if (r.error.code === "DATABASE_ALREADY_CLAIMED") {
    // That answer settles it. The second request is only for the owner's name.
    const said = r.error.details?.claimed_by;
    const claimed_by = (typeof said === "string" && said) || (await lookUpClaimable(api, env, apiKey)).record?.claimed_by || "its new owner";
    const rec: ClaimableRecord = { database: "", ...claimableRecord(env, apiKey), claimed_by };
    delete rec.claim_url;
    saveClaimable(env, apiKey, rec);
    return { ok: true, message: describeClaimable({ state: "claimed", record: rec }, viaAgent)[0]!, claimed_by };
  }
  if (r.error.status === 400) return { ok: false, message: `No link was made, and the old one still works: ${r.error.message}` };
  if (r.error.code === "NOT_A_CLAIMABLE_DATABASE") return { ok: false, message: "This folder's database isn't claimable: it already belongs to a workspace, so there is nothing to claim." };
  if (r.error.status === 404) return { ok: false, message: "This HydraDB server has no claimable databases, so there is nothing to claim." };
  return { ok: false, message: r.error.explain };
}
