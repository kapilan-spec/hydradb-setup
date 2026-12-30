/**
 * The few HydraDB API calls the setup tool makes, over plain fetch. Endpoints
 * and shapes follow the TypeScript SDK (billing-ref/ts-sdk, API-Version 2):
 *
 *   GET  /databases                         list (key check)
 *   GET  /databases/status?database=        data.infra.ready_for_ingestion
 *   POST /context/ingest   (multipart)      type=memory, database, collection, memories=[…]
 *   GET  /context/status?database=&collection=&ids=   data.statuses[0].indexing_status
 *   POST /query            (JSON)           data.chunks
 *   POST /cli/keys         (JSON)           a per-folder key, with the CLI login key
 *   DELETE /cli/keys/{id}                   revoke one of those, or the login key
 *   POST /databases/claimable   (no key)    a database without an account
 *   GET  /databases/claimable               how that database stands
 *   POST /databases/claimable/link          a new link for a person to claim it
 *
 * Every response is an envelope: read `data`, errors in `error.code`.
 */
import { BILLING_URL } from "./config";
import type { CreatedClaimable, CurrentClaimable, NewClaimLink } from "./claimable";
import { neverSent, refusedByProxy } from "./proxy";

const UNREACHABLE = "Could not reach HydraDB. Check your network, and any proxy or firewall that blocks *.hydradb.com.";

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export type ApiError = {
  status: number;
  code?: string;
  message: string;
  /** Plain-language explanation for a person. */
  explain: string;
  /** With status 0: the request surely never reached HydraDB. */
  neverSent?: boolean;
  /** The server's own fields about the refusal. */
  details?: Record<string, unknown>;
};

export type ApiResult<T> = { ok: true; status: number; data: T } | { ok: false; error: ApiError };

/**
 * How the tool names itself to HydraDB, as "<name>/<version>". It used to say
 * hydradb-cli, which is the Python CLI's name, so the two looked like one.
 */
export const CLIENT = "hydradb-setup/0.3.9";
export const USER_AGENT = CLIENT;

export class HydraApi {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly fetchFn: FetchFn = fetch,
    private readonly extraHeaders: Record<string, string> = {},
  ) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      "API-Version": "2",
      "User-Agent": USER_AGENT,
      "X-HydraDB-Client": CLIENT,
      ...this.extraHeaders,
      ...extra,
    };
  }

  async request<T>(method: string, path: string, opts: { query?: Record<string, string>; json?: unknown; form?: Record<string, string>; headers?: Record<string, string> } = {}): Promise<ApiResult<T>> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    let body: BodyInit | undefined;
    const headers = this.headers(opts.headers);
    if (opts.json !== undefined) {
      body = JSON.stringify(opts.json);
      headers["Content-Type"] = "application/json";
    } else if (opts.form) {
      const fd = new FormData();
      for (const [k, v] of Object.entries(opts.form)) fd.append(k, v);
      body = fd;
    }
    let res: Response;
    let text: string;
    try {
      // The body is read inside the same guard: a connection can drop (or
      // time out) after the headers arrived.
      res = await this.fetchFn(url.toString(), { method, headers, body, signal: AbortSignal.timeout(30_000) });
      // Before the body is read: the headers settle it, even if the rest is cut off.
      if (refusedByProxy(res)) return { ok: false, error: { status: 0, message: "refused by a proxy", explain: UNREACHABLE, neverSent: true } };
      text = await res.text();
    } catch (err) {
      return { ok: false, error: { status: 0, message: String((err as Error).message || err), explain: UNREACHABLE, neverSent: neverSent(err) } };
    }
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) return { ok: false, error: explainError(res.status, parsed, text) };
    const env = parsed as { data?: T } | null;
    return { ok: true, status: res.status, data: (env && typeof env === "object" && "data" in env ? env.data : parsed) as T };
  }

  /** A key of its own for one project folder, made with the CLI login key (POST /cli/keys). */
  createProjectKey(folder: string, device: string) {
    return this.request<{ api_key_id?: string; full_api_key?: string; label?: string; created_at?: string; workspace_id?: string }>("POST", "/cli/keys", {
      json: { folder, device },
    });
  }

  /** Revoke a project key this login made, or the login key itself (DELETE /cli/keys/{id}). */
  revokeKey(apiKeyId: string) {
    return this.request<unknown>("DELETE", `/cli/keys/${encodeURIComponent(apiKeyId)}`);
  }

  /** Never repeated by itself: a create whose answer was lost may have been done. */
  createClaimable(body: { database?: string; email?: string; ref?: string }, device?: string) {
    return this.request<CreatedClaimable>("POST", "/databases/claimable", { json: body, headers: device ? { "X-HydraDB-Device": device } : undefined });
  }

  currentClaimable() {
    return this.request<CurrentClaimable>("GET", "/databases/claimable");
  }

  /** With an email, only that person can claim the database. Without, it stays as it was. */
  newClaimLink(email?: string) {
    return this.request<NewClaimLink>("POST", "/databases/claimable/link", { json: email ? { email } : {} });
  }

  listDatabases() {
    return this.request<unknown>("GET", "/databases");
  }

  databaseStatus(database: string) {
    return this.request<{ database?: string; infra?: { ready_for_ingestion?: boolean } }>("GET", "/databases/status", { query: { database } });
  }

  ingestMemory(database: string, collection: string, memory: { id: string; text: string }) {
    return this.request<{ results?: { id?: string; source_id?: string; status?: string; error?: string | null; error_code?: string; details?: Record<string, unknown> }[] }>("POST", "/context/ingest", {
      form: {
        type: "memory",
        database,
        collection,
        upsert: "true",
        memories: JSON.stringify([{ id: memory.id, text: memory.text, infer: false }]),
      },
    });
  }

  contextStatus(database: string, collection: string, id: string) {
    return this.request<{ statuses?: { indexing_status?: string; error_code?: string; error_message?: string }[] }>("GET", "/context/status", {
      query: { database, collection, ids: id },
    });
  }

  query(database: string, collection: string, query: string) {
    return this.request<{ chunks?: unknown[] }>("POST", "/query", {
      json: { database, collection, query, type: "memory", query_by: "hybrid", mode: "fast" },
    });
  }
}


type ErrorBody = {
  error?: { code?: string; message?: string; details?: Record<string, unknown> } | string;
  detail?: Record<string, unknown> | string;
  message?: string;
  code?: string;
};

/** The workspace is read-only until it has a plan (starter credit spent or expired). */
export function planLimitedMessage(upgradeUrl?: string): string {
  return `Your HydraDB workspace is read-only until you add a plan: ${upgradeUrl || BILLING_URL}`;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** "resets at 00:00 (local time)"; the raw value when it isn't a date. */
export function localResetTime(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** Billing refusals: sent as HTTP 402, or per item inside a 200 ingest reply. */
export const BILLING_CODES = ["PLAN_LIMITED", "DAILY_LIMIT", "DAILY_READ_LIMIT", "FREE_PLAN_DEPRECATED"] as const;

const CLAIM_FIRST = "A person can claim it: `npx -y @hydradb/setup@latest claim` gives the link.";

/** Turn an error response into words a person (or their agent) can act on. */
export function explainError(status: number, body: unknown, raw = ""): ApiError {
  const b = (body && typeof body === "object" ? body : {}) as ErrorBody;
  const errObj = typeof b.error === "object" && b.error ? b.error : undefined;
  // The server's details ride in `detail` (the envelope); older or apierr-shaped
  // replies carry them in `error.details`.
  const detail = (typeof b.detail === "object" && b.detail ? b.detail : undefined) ?? errObj?.details ?? {};
  const code = errObj?.code ?? str(detail.error_code) ?? b.code;
  const message = errObj?.message ?? (typeof b.error === "string" ? b.error : undefined) ?? b.message ?? (raw.slice(0, 300) || `HTTP ${status}`);
  const upgradeUrl = str(detail.upgrade_url) ?? str(errObj?.details?.upgrade_url);
  const link = upgradeUrl || BILLING_URL;
  let explain: string;
  if (code === "CLAIMABLE_DATABASE_EXPIRED")
    explain =
      `This database was deleted because ${detail.deleted_empty === true ? "nothing was added to it and " : ""}nobody claimed it. Your own files were not touched. Run \`npx -y @hydradb/setup@latest init\` again for a new one, or run \`npx -y @hydradb/setup@latest login\` first to use your HydraDB account.`;
  else if (detail.claimable === true && code === "PLAN_LIMITED")
    explain = `This claimable database has used its included usage. Searching still works, with a small daily limit; adding content doesn't. To add more, a person claims it and adds a plan: \`npx -y @hydradb/setup@latest claim\` gives the link.`;
  else if (detail.claimable === true && (code === "DAILY_READ_LIMIT" || code === "DAILY_LIMIT"))
    explain = `This claimable database has used today's limit. It resets at ${localResetTime(str(detail.resets_at)) ?? "midnight UTC"}. ${CLAIM_FIRST}`;
  else if (code === "CLAIM_REQUIRED") explain = `That needs an owner, and nobody owns this claimable database yet. ${CLAIM_FIRST}`;
  else if (status === 401) explain = "The API key was refused. It may have been revoked: run `npx -y @hydradb/setup@latest login` again.";
  else if (status === 403) explain = "This key is not allowed to do that in this workspace (for example a read-only member's key).";
  else if (status === 402 && code === "PLAN_LIMITED") explain = planLimitedMessage(upgradeUrl);
  else if (status === 402 && (code === "DAILY_READ_LIMIT" || code === "DAILY_LIMIT")) {
    const counter = str(detail.counter) ?? (code === "DAILY_READ_LIMIT" ? "reads" : "usage");
    const used = num(detail.used);
    const limit = num(detail.limit);
    const resets = localResetTime(str(detail.resets_at));
    const count = used !== undefined && limit !== undefined ? ` (${used}/${limit})` : "";
    explain = `Daily ${counter} limit reached${count}; resets at ${resets ?? "midnight UTC"}. Upgrade to remove the limit: ${link}`;
  } else if (status === 402 && code === "FREE_PLAN_DEPRECATED")
    explain = `This workspace is on the old Free plan, which has ended. Choose a plan to keep using HydraDB: ${link}`;
  else if (status === 402) explain = `Your plan does not allow this right now. See ${link}`;
  else if (status === 404) explain = "Not found: the database name may be wrong, or it was deleted. Check it on https://dashboard.hydradb.com/databases.";
  else if (status === 429) explain = "Too many requests right now. Wait a minute and try again.";
  else if (status >= 500) explain = "HydraDB had a problem on its side. Try again in a minute.";
  else explain = message;
  return { status, code, message, explain, details: detail };
}
