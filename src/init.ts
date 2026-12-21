/**
 * `hydradb init`: link this folder to a database, put the key in the env file
 * without printing it, keep it out of git, install the SDK and the agent's
 * HydraDB tooling, then tell the API which agent was set up.
 */
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { apiBase, deviceId, forgetProjectKey, sameOrigin, signInBase, keyIdOf, readLogin, recordProjectKey, signIns, sanitizeDeviceName, type Env, type LoginConfig } from "./config";
import { display, type Change } from "./fsutil";
import { HydraApi, type FetchFn } from "./api";
import { applyPlan, isAgentId, plan, type AgentId } from "./agents";
import { detectProject, ensureGitignore, installSdk, recordPythonDependency, notIgnoredByGit, parseDotenv, trackedByGit, upsertEnvFile, readLink, writeLink, type EnvLine, type EnvWriteResult } from "./project";
import { readText } from "./fsutil";
import { resolveCreds } from "./creds";
import type { Runner } from "./runner";
import { unreachable } from "./proxy";
import { announceClaimLink, checkCanSave, describeLimits, describeClaimable, explainCreateFailure, lookUpClaimable, saveClaimable, claimableOffered, type CreatedClaimable, type Claimable } from "./claimable";
import { FUNNEL_EVENTS, hideClaimLink, loadExperiments, trackOnce, type Experiments } from "./analytics";
import { CLAIM_AFTER_QUERY_HINT, EMAIL_FIRST_AGENT, MCP_SIGNUP_CLAIMABLE, emailRequired, mcpRequiresSignup } from "./experiments";

const DEFAULT_DATABASE = "my-first-db";
const UNCONFIRMED = "If a claimable database was made anyway, nobody has its key, and it is deleted by itself. To try once more, run the same command again.";

export const GOALS = ["agent", "knowledge", "coding", "explore"] as const;

export type InitOptions = {
  dir: string;
  home: string;
  env: Env;
  runner: Runner;
  fetchFn: FetchFn;
  agent?: string;
  workspace?: string;
  database?: string;
  collection?: string;
  keyFromEnv?: boolean;
  noSdk?: boolean;
  goal?: string;
  force?: boolean;
  baseFlag?: string;
  /** This computer's name for the key label (default: the short host name). */
  device?: string;
  /** Called when there is no key at all; returns a login or throws. */
  loginIfNeeded?: () => Promise<LoginConfig>;
  /** --claimable: a database without an account. */
  claimable?: boolean;
  /** --email: the only person who can claim the new database. They get the link by email too. */
  email?: string;
  /** --plugin: also write the key file that HydraDB's coding-agent plugins read. */
  plugin?: boolean;
  /** --account: the HydraDB account, also where the folder has a claimable database. */
  account?: boolean;
  /** An agent reads the result first, not the person. */
  viaAgent?: boolean;
  /** Asks a person at the terminal. Unset: nobody is there, so the question goes to the caller as StartChoice. */
  ask?: (q: StartChoice) => Promise<"claimable" | "account">;
  /**
   * Asks the person at the terminal for the address the claim link is for,
   * when --email gave none. Undefined answer: go on without one.
   */
  askEmail?: () => Promise<string | undefined>;
  log?: (line: string) => void;
  /** Experiment assignment. Unset: load it (control when PostHog is missing or unreachable). */
  experiments?: Experiments;
};

export type InitResult = {
  ok: boolean;
  agent?: AgentId;
  database: string;
  workspace_id?: string;
  changes: Change[];
  warnings: string[];
  next_steps: string[];
  restart?: string;
  tooling?: string;
  env_file: string;
  /** Where this folder's key came from: a new per-folder key, the one already in the env file, the login key (server without per-folder keys), or the cloud environment. */
  key: "project" | "existing" | "login" | "env";
  /** The per-folder key's label, when one was made. Never the key. */
  key_label?: string;
  /** The signed-in account, when its key is used. */
  account?: string;
  claimable?: {
    status: "created" | "live" | "claimed";
    expires_at?: string;
    /** When it is deleted if nothing is added to it. */
    delete_if_empty_at?: string;
    /** As good as ownership of the database: for the person, not for code or a pull request. */
    claim_url?: string;
    /** The only address that can claim it. Absent: anyone with the link can. */
    claim_email?: string;
    /** Whether the link was sent to claim_email just now. */
    emailed?: boolean;
    claimed_by?: string;
    limits?: CreatedClaimable["limits"];
    /** What to tell the person. */
    tell_user: string[];
  };
};

export class InitError extends Error {}

/** No key and no sign-in: the person picks how to start. */
export class StartChoice extends InitError {
  constructor(
    /** The folder's claimable database is gone, so the account is the better way on. */
    readonly expired: boolean,
  ) {
    super(
      expired
        ? "This folder's HydraDB database was deleted, because nobody claimed it. Your own files were not touched. How do you want to go on?"
        : "This computer is not signed in to HydraDB. How do you want to start?",
    );
  }
}

/** No claimable database could be made. With someone at the terminal, setup goes on with the sign-in. */
class ClaimableUnavailable extends InitError {}

/** email-first, and the agent ran without --email. Exit 2 so the agent asks the person. */
export class EmailNeeded extends InitError {
  constructor() {
    super(EMAIL_FIRST_AGENT);
  }
}

function exportedKey(envFile: string): string {
  return `This environment has a HydraDB key in HYDRADB_API_KEY, and it is used before any key in ${envFile}. Nothing was changed. To use that key, run init with --key-from-env. Otherwise unset it (\`unset HYDRADB_API_KEY\`), then run init again.`;
}

export function refuseDir(dir: string, home: string, force?: boolean): string | null {
  if (force) return null;
  const real = path.resolve(dir);
  if (real === path.parse(real).root) return "Refusing to set up HydraDB in the filesystem root. Run it in your app's folder (or pass --force).";
  if (real === path.resolve(home)) return "Refusing to set up HydraDB in your home folder. Run it in your app's folder, or create one first (or pass --force).";
  return null;
}

export async function runInit(o: InitOptions): Promise<InitResult> {
  try {
    return await initOnce(o);
  } catch (err) {
    if (!(err instanceof ClaimableUnavailable) || !o.loginIfNeeded) throw err;
    o.log?.(`${err.message} Going on with your HydraDB account.`);
    return initOnce({ ...o, claimable: false, email: undefined, account: true });
  }
}

async function initOnce(o: InitOptions): Promise<InitResult> {
  const refusal = refuseDir(o.dir, o.home, o.force);
  if (refusal) throw new InitError(refusal);
  if (!fs.existsSync(o.dir) || !fs.statSync(o.dir).isDirectory()) throw new InitError(`${o.dir} is not a folder.`);
  if (o.agent && !isAgentId(o.agent)) throw new InitError(`Unknown --agent "${o.agent}". Use one of: claude-code, codex, cursor, vscode, copilot-cli, copilot-agent, windsurf, gemini, openclaw, generic.`);
  if (o.goal && !(GOALS as readonly string[]).includes(o.goal)) throw new InitError(`Unknown --goal "${o.goal}". Use one of: ${GOALS.join(", ")}.`);
  const experiments = o.experiments ?? (await loadExperiments(o.env));
  const requireSignup = mcpRequiresSignup(experiments);

  if (o.plugin && !o.agent) throw new InitError("--plugin goes with --agent <id>: the agent that has the HydraDB plugin (generic if it has no id of its own). Nothing was changed.");
  if (o.claimable && (o.account || o.keyFromEnv || o.workspace)) {
    throw new InitError(`--claimable makes a database without an account, so it can't be used with ${o.account ? "--account" : o.keyFromEnv ? "--key-from-env" : "--workspace"}. Nothing was changed.`);
  }

  if (o.email !== undefined && !o.claimable) {
    throw new InitError("--email says who can claim a claimable database, so it goes with --claimable. Nothing was changed.");
  }

  const warnings: string[] = [];
  const changes: Change[] = [];

  // The folder's env files, read in the order every reader uses
  // (resolveCreds): .env.local, then .env. A key already in one of them
  // decides which file init writes; otherwise the project's default.
  const info = detectProject(o.dir);
  const ENV_FILES = [".env.local", ".env"] as const;
  const fileVars = Object.fromEntries(ENV_FILES.map((n) => [n, parseDotenv(readText(path.join(o.dir, n)) ?? "")])) as Record<(typeof ENV_FILES)[number], Record<string, string>>;
  const effective = (k: string) => {
    for (const n of ENV_FILES) {
      const v = fileVars[n][k]?.trim();
      if (v) return { v, file: n };
    }
    return undefined;
  };
  const folderKey = effective("HYDRADB_API_KEY")?.v;
  const envFile = effective("HYDRADB_API_KEY")?.file ?? info.envFile;

  // The key: env (cloud agents) → the folder's claimable database → CLI login
  // → the folder's own key → the person's choice: a claimable database, or a sign-in.
  let apiKey: string | undefined;
  let login: LoginConfig | null = null;
  let mode: "env" | "account" | "folder" | "create" = "env";
  let claimable: Claimable = { state: "none" };
  const folderBase = resolveCreds(o.dir, { ...o.env, HYDRADB_API_KEY: undefined }, o.baseFlag).baseUrl;
  if (o.keyFromEnv) {
    apiKey = o.env.HYDRADB_API_KEY;
    if (!apiKey) throw new InitError("--key-from-env was given but HYDRADB_API_KEY is not set in this environment. Add it to the agent's secrets first.");
  } else {
    login = readLogin(o.env);
    if (folderKey && !signIns(login).some((si) => si.api_key === folderKey)) {
      claimable = await lookUpClaimable(new HydraApi(folderBase, folderKey, o.fetchFn), o.env, folderKey);
    }
    const isClaimable = claimable.state === "live" || claimable.state === "claimed" || (claimable.state === "unknown" && !!claimable.record);
    const gone = claimable.state === "expired";
    // Asked for the account, or for a workspace of it, and this database isn't in it.
    const leaves = claimable.state === "claimed" ? !!o.workspace && o.workspace !== claimable.record?.workspace_id : o.account || !!o.workspace;
    if (o.claimable) {
      if (requireSignup) throw new InitError(MCP_SIGNUP_CLAIMABLE);
      mode = isClaimable && claimable.state !== "claimed" && !o.force ? "folder" : "create";
      if (mode === "create" && folderKey && !gone && !o.force) {
        throw new InitError(
          claimable.state === "claimed"
            ? `This folder's database already belongs to ${claimable.record?.claimed_by}, so it no longer expires. Nothing was changed. Run init without --claimable to keep using it, or pass --force for a new claimable database here.`
            : `${envFile} already has a HydraDB key. Nothing was changed. Run init without --claimable to use it, or pass --force to replace it with a claimable database's.`,
        );
      }
    } else if (isClaimable && !leaves) mode = "folder";
    else if (login || o.account || o.workspace) mode = "account";
    else if (folderKey && !gone) {
      if (claimable.state === "refused") throw new InitError(`The HydraDB key in ${envFile} was refused: it may have been revoked. Nothing was changed. Run \`npx -y @hydradb/setup@latest login\`, then run init again with --force to replace it.`);
      mode = "folder";
    } else if (o.env.HYDRADB_API_KEY?.trim()) {
      throw new InitError(exportedKey(envFile));
    } else {
      const choice = new StartChoice(gone);
      // mcp-requires-signup: no claimable database; the existing login path.
      if (requireSignup) mode = "account";
      // Not offered where the server has none: then it is the sign-in, as ever.
      else if (!(await claimableOffered(new HydraApi(folderBase, "", o.fetchFn)))) mode = "account";
      else if (o.ask) mode = (await o.ask(choice)) === "claimable" ? "create" : "account";
      else throw choice;
    }
    if (mode === "account") {
      if (!login && o.loginIfNeeded) login = await o.loginIfNeeded();
      if (!login) throw new InitError("Not signed in. Run `npx -y @hydradb/setup@latest login` first (the user approves it in a browser), then run init again.");
      apiKey = login.api_key;
    } else {
      // Everything that reads this folder takes an exported key first.
      const exported = o.env.HYDRADB_API_KEY?.trim();
      if (exported && (mode === "create" || exported !== folderKey)) throw new InitError(exportedKey(envFile));
      login = null;
      apiKey = mode === "folder" ? folderKey : undefined;
    }
  }
  // A claimable database this folder used, and won't use any more.
  const dropped = mode !== "folder" && (claimable.state === "expired" || !!claimable.record) ? claimable : undefined;
  if (dropped && dropped.state !== "expired" && dropped.record) {
    warnings.push(...describeClaimable(dropped, o.viaAgent === true).map((line, i) => (i ? line : `This folder no longer uses ${dropped.record!.database}. ${line}`)));
  }

  // A database or collection the folder already uses must agree with the
  // one asked for: readers would keep using the old one while the link and
  // the agent name the new one.
  for (const [k, want, flag] of [["HYDRADB_DATABASE", o.database, "--database"], ["HYDRADB_COLLECTION", o.collection, "--collection"]] as const) {
    if (!want) continue;
    if (o.keyFromEnv) {
      const have = o.env[k]?.trim();
      if (have && have !== want) throw new InitError(`This environment sets ${k}=${have}, but this setup asks for ${want}. Nothing was changed. Change that secret in the agent's environment, or run init with ${flag} ${have}.`);
      continue;
    }
    const have = effective(k);
    if (have && have.v !== want && !(dropped && have.file === envFile) && (!o.force || have.file !== envFile)) {
      throw new InitError(
        `${have.file} already sets ${k}=${have.v}, but this setup asks for ${want}. Nothing was changed. ` +
          (have.file === envFile ? `Pass --force to replace it, or run init with ${flag} ${have.v}.` : `Edit ${have.file} (it is read before ${envFile}), or run init with ${flag} ${have.v}.`),
      );
    }
  }
  // An account has no database by the name of a claimable one it never owned.
  const folderDatabase = dropped && mode === "account" ? undefined : effective("HYDRADB_DATABASE")?.v || (mode === "folder" ? (readLink(o.dir)?.database ?? claimable.record?.database) : undefined);
  let database = o.database || (o.keyFromEnv ? o.env.HYDRADB_DATABASE : folderDatabase) || login?.database || (mode === "create" ? DEFAULT_DATABASE : undefined);
  const collection = o.collection || (o.keyFromEnv ? o.env.HYDRADB_COLLECTION : effective("HYDRADB_COLLECTION")?.v) || undefined;
  if (!database) throw new InitError("No database given. Run `npx -y @hydradb/setup@latest login` first (its sign-in page picks a database, or creates my-first-db), or pass --database <name>.");
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(database)) throw new InitError(`"${database}" is not a valid database name.`);
  if (mode === "create" || mode === "folder") {
    const exported = o.env.HYDRADB_DATABASE?.trim();
    if (exported && exported !== database) {
      throw new InitError(`This environment sets HYDRADB_DATABASE=${exported}, which is used before this folder's own settings, but this setup is for ${database}. Nothing was changed. Unset it (\`unset HYDRADB_DATABASE\`), then run init again.`);
    }
  } else if (dropped && mode === "account") {
    // The old database's name in a file that is read before the one written below.
    const have = effective("HYDRADB_DATABASE");
    if (have && have.v !== database && have.file !== envFile) {
      throw new InitError(`${have.file} still sets HYDRADB_DATABASE=${have.v}, the claimable database this folder no longer uses, and it is read before ${envFile}. Nothing was changed. Remove that line, then run init again.`);
    }
  }
  let workspaceId = o.workspace || login?.workspace_id || (mode === "folder" ? (claimable.record?.workspace_id ?? readLink(o.dir)?.workspace_id) : undefined);
  // The login key only works in its own workspace: going on would write
  // memories into the signed-in workspace while the link names another.
  if (o.workspace && login?.workspace_id && o.workspace !== login.workspace_id) {
    throw new InitError(
      `You are signed in to workspace ${login.workspace_id}, but this setup is for ${o.workspace}. Nothing was changed. Sign in to that workspace with \`npx -y @hydradb/setup@latest login --workspace ${o.workspace}\`, then run init again.`,
    );
  }
  // A folder's own key goes where everything that reads the folder will send it.
  const base = mode === "folder" || mode === "create" ? folderBase : apiBase(o.env, o.baseFlag, login);
  // The login key only ever goes to the server it was made for.
  if (login && !sameOrigin(base, login.base_url)) {
    throw new InitError(
      `You are signed in to ${login.base_url}, but the API URL here is ${base} (from ${o.baseFlag ? "--base-url" : "HYDRADB_BASE_URL"}). Nothing was changed, and your key was not sent there. Sign in to that server with \`npx -y @hydradb/setup@latest login --base-url ${base}\`, or drop the override.`,
    );
  }
  const shown = (p: string) => display(p, o.home, o.dir);
  const agent = o.agent as AgentId | undefined;

  // Key files must stay out of git, checked before any key exists: a file git
  // already tracks would carry the key into the next commit whatever
  // .gitignore says, and a later `!rule` can un-ignore it.
  const ignore = [
    ...(o.keyFromEnv ? [] : [envFile]),
    ...(agent ? plan(agent, { dir: o.dir, home: o.home, database, workspaceId, apiKey: undefined, keyFromEnv: !!o.keyFromEnv, plugin: o.plugin, runner: o.runner }).gitignore : []),
  ];
  let gitignored: ReturnType<typeof ensureGitignore> | null = null;
  if (ignore.length) {
    const tracked = await trackedByGit(o.dir, ignore, o.runner);
    if (tracked?.length) {
      const list = tracked.join(" ");
      throw new InitError(
        `${tracked.join(", ")} ${tracked.length === 1 ? "is" : "are"} tracked by git, so a key written there would go into your next commit. Nothing was changed. Stop tracking ${tracked.length === 1 ? "it" : "them"} with \`git rm --cached ${list}\` (the file stays on disk), then run init again.`,
      );
    }
    gitignored = ensureGitignore(o.dir, ignore);
    if (tracked) {
      let open = await notIgnoredByGit(o.dir, ignore, o.runner);
      if (open.length) {
        const again = ensureGitignore(o.dir, open, open);
        gitignored = { action: again.action === "unchanged" ? gitignored.action : again.action === "created" ? "created" : "updated", added: [...gitignored.added, ...again.added] };
        open = await notIgnoredByGit(o.dir, ignore, o.runner);
      }
      if (open.length) {
        throw new InitError(`git still doesn't ignore ${open.join(", ")} after .gitignore was updated (another ignore rule un-ignores it). Fix that so the key file is ignored, then run init again. No key was made.`);
      }
    }
  }

  // The folder's own key. One login per computer, one key per folder: the
  // login key only asks the API for a folder key and is never written into a
  // project unless the server can't make folder keys yet.
  let keySource: InitResult["key"] = o.keyFromEnv ? "env" : "login";
  let keyLabel: string | undefined;
  let forceKey = false;
  let wrote: EnvWriteResult | null = null;
  let created: CreatedClaimable | undefined;
  if (mode === "folder") keySource = "existing";
  if (mode === "folder" && o.email && claimable.record?.claim_email !== o.email.trim().toLowerCase()) {
    warnings.push(`This folder already has its database, so --email changed nothing. \`npx -y @hydradb/setup@latest claim --email ${o.email}\` makes a claim link for that address.`);
  }
  if (mode === "create") {
    try {
      checkCanSave(o.env, o.dir);
    } catch (err) {
      throw new InitError(`A claimable database's key and link couldn't be saved here, so none was made: ${(err as Error).message}`);
    }
    // Asked last, once nothing else can stop the create: an address typed
    // for a database that is then not made would be asked for again.
    let email = o.email ?? (o.askEmail ? await o.askEmail() : undefined);
    if (emailRequired(experiments) && !email?.trim()) {
      if (o.askEmail) throw new InitError("This setup emails the claim link to you, so it needs your email address. Nothing was changed.");
      throw new EmailNeeded();
    }
    const r = await new HydraApi(base, "", o.fetchFn).createClaimable({ database, ...(email ? { email } : {}) }, deviceId(o.env));
    if (!r.ok && r.error.status === 400) throw new InitError(`No claimable database was made: ${r.error.message}`);
    const d = r.ok ? r.data : undefined;
    if (!d?.api_key || !d.database) {
      const cause: ReturnType<typeof explainCreateFailure> = r.ok || r.error.status === 0 ? { why: "HydraDB didn't confirm that one was made", sure: false } : explainCreateFailure(r.error);
      const account = (cause.signUp ? `To go on now, sign up for a free account (${cause.signUp}) and run` : "Use a HydraDB account instead: run") + " `npx -y @hydradb/setup@latest login` (the user approves it in a browser), then run init again with --account.";
      if (!r.ok && r.error.status === 0) throw new InitError(`${unreachable([base], o.env)} ${r.error.neverSent ? "No claimable database was made." : `No key was saved. ${UNCONFIRMED}`}`);
      throw new ClaimableUnavailable(`Claimable databases aren't available right now: ${cause.why}. ${cause.sure ? "" : `${UNCONFIRMED} `}${o.loginIfNeeded ? "" : account}`.trim());
    }
    created = d;
    apiKey = d.api_key;
    database = d.database;
    workspaceId = d.workspace_id;
    keySource = "project";
    if (folderKey && !dropped && claimable.state !== "refused") warnings.push(`The key that was in ${envFile} still works. If you don't need it any more, revoke it in the dashboard under API keys.`);
    claimable = { state: "live", record: { database, workspace_id: d.workspace_id, expires_at: d.expires_at, claim_url: d.claim_url, claim_email: d.claim_email }, delete_if_empty_at: d.delete_if_empty_at };
    // This is the only time the key and the link are shown, so they are saved
    // before anything else can fail.
    try {
      saveClaimable(o.env, d.api_key, claimable.record!);
      wrote = upsertEnvFile(path.join(o.dir, envFile), [{ key: "HYDRADB_API_KEY", value: d.api_key }], true);
    } catch (err) {
      throw new InitError(`The claimable database ${database} was made, but its key couldn't be saved: ${(err as Error).message}${d.claim_url ? ` To keep it, open this link and sign in: ${d.claim_url}` : ""}`);
    }
  }
  if (!o.keyFromEnv && login) {
    const existing = dropped ? undefined : fileVars[envFile as (typeof ENV_FILES)[number]]?.HYDRADB_API_KEY?.trim();
    if (existing && existing !== login.api_key && !o.force) {
      apiKey = existing;
      keySource = "existing";
    } else {
      const folder = path.basename(path.resolve(o.dir));
      const device = sanitizeDeviceName(o.device ?? os.hostname().split(".")[0] ?? "");
      const made = await new HydraApi(base, login.api_key, o.fetchFn).createProjectKey(folder, device);
      if (made.ok && made.data?.full_api_key && made.data.api_key_id) {
        apiKey = made.data.full_api_key;
        keySource = "project";
        keyLabel = made.data.label || `${folder} on ${device}`;
        forceKey = true;
        recordProjectKey(o.env, {
          api_key_id: made.data.api_key_id,
          label: keyLabel,
          folder: path.resolve(o.dir),
          created_at: made.data.created_at || new Date().toISOString(),
        });
        // The folder's earlier keys are replaced: revoke them (each with the
        // sign-in that made it). One that can't be revoked stays on record.
        for (const si of signIns(readLogin(o.env))) {
          for (const old of (si.project_keys ?? []).filter((k) => k.folder === path.resolve(o.dir) && k.api_key_id !== made.data!.api_key_id)) {
            const r = await new HydraApi(signInBase(o.env, o.baseFlag, si), si.api_key, o.fetchFn).revokeKey(old.api_key_id);
            if (r.ok || r.error.status === 404) forgetProjectKey(o.env, old.api_key_id);
            else warnings.push(`The previous key for this folder ("${old.label}") still works: it couldn't be revoked (${r.error.explain}). Revoke it in the dashboard under API keys, or with \`logout --revoke\`.`);
          }
        }
      } else if (!made.ok && made.error.status === 404) {
        warnings.push("This HydraDB server can't make a key per folder yet, so this folder uses your login key.");
        if (existing) keySource = "existing";
      } else if (!made.ok && (made.error.status === 0 || made.error.status >= 500)) {
        warnings.push(`Couldn't create a key for this folder (${made.error.explain}) so it uses your login key for now. Run init again later to give it its own.`);
        if (existing) keySource = "existing";
      } else if (!made.ok && made.error.status === 403) {
        throw new InitError(
          made.error.code === "NOT_CLI_LOGIN"
            ? "Your saved login can't create folder keys. Run `npx -y @hydradb/setup@latest login` again, then init."
            : "You can't create keys in this workspace (only writers and owners can). Ask a workspace owner, or sign in to another workspace.",
        );
      } else if (!made.ok && made.error.status === 429) {
        throw new InitError("This login has made too many folder keys. Revoke the ones you no longer use (dashboard → API keys, or `npx -y @hydradb/setup@latest logout --revoke`), then run init again.");
      } else {
        throw new InitError(`Couldn't create a key for this folder: ${made.ok ? "the server sent no key" : made.error.explain}`);
      }
    }
  }

  // 1. Link file.
  changes.push({ path: ".hydradb", action: writeLink(o.dir, { workspace_id: workspaceId, database, collection, base_url: base }), note: `database link → ${database}` });

  // 2. Env file (never when the key already lives in the cloud environment).
  if (!o.keyFromEnv) {
    const envPath = path.join(o.dir, envFile);
    // A new folder key replaces the login key a server without folder keys left here.
    const k = wrote ?? (forceKey || dropped ? upsertEnvFile(envPath, [{ key: "HYDRADB_API_KEY", value: apiKey! }], true) : null);
    const vars: EnvLine[] = [
      { key: "HYDRADB_API_KEY", value: apiKey! },
      { key: "HYDRADB_DATABASE", value: database },
    ];
    if (collection) vars.push({ key: "HYDRADB_COLLECTION", value: collection });
    const r = upsertEnvFile(envPath, vars, o.force || !!dropped);
    if (k) {
      r.added.unshift(...k.added);
      r.replaced.unshift(...k.replaced);
      if (k.action === "created") r.action = "created";
      else if (k.action === "updated" && r.action === "unchanged") r.action = "updated";
    }
    const bits = [r.added.length ? `added ${r.added.join(", ")}` : "", r.replaced.length ? `replaced ${r.replaced.join(", ")}` : "", r.kept.length ? `kept existing ${r.kept.join(", ")} (use --force to replace)` : ""].filter(Boolean);
    changes.push({ path: envFile, action: r.action, note: (bits.join("; ") || "already set") + " (values not displayed)" });
    if (r.kept.includes("HYDRADB_API_KEY")) warnings.push(`${envFile} already had a different HYDRADB_API_KEY; it was kept. Pass --force to replace it.`);
  }

  // 3. Agent plan. A database that may still be deleted is "live"; one claimed keeps its own key.
  const standing = (mode !== "folder" && mode !== "create") || !claimable.record ? undefined : claimable.state === "claimed" ? "claimed" : "live";
  const pl = agent
    ? plan(agent, { dir: o.dir, home: o.home, database, workspaceId, apiKey: o.keyFromEnv ? undefined : apiKey, keyFromEnv: !!o.keyFromEnv, claimable: standing, plugin: o.plugin, runner: o.runner })
    : null;

  if (o.plugin && o.keyFromEnv) warnings.push("--plugin wrote no key file: with --key-from-env the plugin reads HYDRADB_API_KEY and HYDRADB_DATABASE from the environment.");

  // 4. .gitignore (updated before any key was made, above).
  if (gitignored) {
    const g = gitignored;
    changes.push({ path: ".gitignore", action: g.action, note: g.added.length ? `+${g.added.length} line${g.added.length === 1 ? "" : "s"}` : "already ignores the key files" });
  }

  // 5. SDK.
  if (o.noSdk || o.goal === "coding") {
    changes.push({ action: "skipped", note: o.goal === "coding" ? "SDK not installed (goal: context for your coding agent)" : "SDK not installed (--no-sdk)" });
  } else {
    const manifest = recordPythonDependency(o.dir, info);
    if (manifest) changes.push(manifest);
    changes.push(await installSdk(o.dir, info, o.runner));
  }

  // 6. Agent tooling.
  if (pl) {
    for (const c of await applyPlan(pl, { dir: o.dir, home: o.home, database, keyFromEnv: !!o.keyFromEnv, runner: o.runner })) {
      changes.push(c.path ? { ...c, path: shown(c.path) } : c);
    }
  }

  const hideLink = standing === "live" && hideClaimLink(experiments, o.env, keyIdOf(apiKey ?? ""));
  if (standing === "live" && agent) {
    await trackOnce(o.env, keyIdOf(apiKey ?? ""), "agent_connected", FUNNEL_EVENTS.agentConnected, {
      agent,
      workspace_id: workspaceId,
      has_claim_email: !!claimable.record?.claim_email,
    }, undefined, experiments);
  }

  // 7. Tell the API which agent was set up (and check the key works).
  const api = new HydraApi(base, apiKey!, o.fetchFn, agent ? { "X-HydraDB-Setup-Agent": agent } : {});
  const check = await api.databaseStatus(database);
  if (!check.ok) warnings.push(`Couldn't confirm the database yet: ${check.error.explain}`);
  const offer = keySource === "project" && login && (await claimableOffered(new HydraApi(folderBase, "", o.fetchFn)));

  return {
    ok: true,
    agent,
    database,
    workspace_id: workspaceId,
    changes,
    warnings,
    next_steps: [
      ...(pl?.nextSteps ?? []),
      ...(offer ? ["`init --claimable --force` makes a claimable database here instead of using your account's."] : []),
      "`npx -y @hydradb/setup@latest doctor` checks the setup: it stores a test memory and finds it again.",
    ],
    restart: pl?.restart,
    tooling: pl?.tooling,
    env_file: envFile,
    key: keySource,
    key_label: keyLabel,
    ...(login ? { account: login.email } : {}),
    ...(standing
      ? {
          claimable: {
            status: created ? "created" : standing,
            expires_at: standing === "live" ? claimable.record?.expires_at : undefined,
            delete_if_empty_at: standing === "live" ? claimable.delete_if_empty_at : undefined,
            claim_url: hideLink ? undefined : claimable.record?.claim_url,
            claim_email: claimable.record?.claim_email,
            emailed: created?.emailed,
            claimed_by: claimable.record?.claimed_by,
            limits: created?.limits,
            tell_user: hideLink
              ? [...announceClaimLink(created?.message, claimable, o.viaAgent === true, true), CLAIM_AFTER_QUERY_HINT]
              : announceClaimLink(created?.message, claimable, o.viaAgent === true),
          } as const,
        }
      : {}),
  };
}

const ICON: Record<string, string> = { created: "+", updated: "~", unchanged: "=", skipped: "-" };

export function formatInit(r: InitResult, workspaceName?: string): string {
  const out: string[] = [];
  out.push("HydraDB setup complete", "──────────────────────────────");
  const t = r.claimable;
  if (t) out.push(`✓ ${t.status === "created" ? "Claimable database created" : t.status === "live" ? "Using your claimable database" : "Using your database"}: ${r.database}`);
  else if (r.account) out.push(`✓ Using your account: ${r.account}`);
  out.push(`✓ Folder linked to ${r.database}${workspaceName ? ` (${workspaceName})` : ""}`);
  const env = r.changes.find((c) => c.path === r.env_file);
  if (env) {
    const whose =
      t?.status === "created" ? "the claimable database's key" : r.key === "project" ? `a new key for this folder${r.key_label ? `, "${r.key_label}"` : ""}` : r.key === "existing" ? "the key already there" : "your login key";
    out.push(`✓ HYDRADB_API_KEY in ${r.env_file}: ${whose} (not displayed)`);
  }
  if (r.tooling) out.push(`✓ ${r.tooling}`);
  for (const w of r.warnings) out.push(`! ${w}`);
  if (t) {
    out.push("", ...t.tell_user);
    const included = describeLimits(t.limits);
    if (included) out.push(`Included: ${included}.`);
  }
  if (r.restart) out.push("", `⚡ ${r.restart}`);
  out.push("", "Every change made:");
  const changed = r.changes.filter((c) => c.action === "created" || c.action === "updated");
  changed.forEach((c, i) => out.push(`${i + 1}. ${c.path ?? c.command ?? ""}: ${c.note ?? c.action}`));
  if (!changed.length) out.push("(nothing: everything was already set up)");
  const other = r.changes.filter((c) => c.action === "unchanged" || c.action === "skipped");
  if (other.length) {
    out.push("", "Left as they were:");
    for (const c of other) out.push(`${ICON[c.action]} ${c.path ?? c.command ?? ""}${c.note ? `${c.path || c.command ? ": " : ""}${c.note}` : ""}`);
  }
  if (r.next_steps.length) {
    out.push("", "What is left:");
    for (const s of r.next_steps) out.push(`- ${s}`);
  }
  out.push("", "Your other plugins, MCP servers and settings are unchanged.");
  return out.join("\n");
}
