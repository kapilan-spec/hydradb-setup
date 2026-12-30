/**
 * Entry point: `npx @hydradb/setup <login|init|doctor|status|claim|mcp|unlink|logout>`.
 *
 * Output goes to stdout (human text, or JSON with --json). Progress and the
 * sign-in link go to stderr, so `--json` stdout stays parseable for agents.
 * No command ever prints an API key.
 */
import path from "node:path";
import readline from "node:readline/promises";
import { deleteLogin, signInBase, homeDir, keyIdOf, maskKey, readLogin, configFile, signIns, writeLogin, type Env, type ProjectKeyRecord, type SignIn } from "./config";
import { display } from "./fsutil";
import { LoginPending } from "./device";
import { login, runWaiter, type LoginOptions } from "./login";
import { WAITER_ENV, WindowPending, spawnWaiter } from "./window";
import { EmailNeeded, formatInit, InitError, runInit, StartChoice } from "./init";
import { formatDoctor, runDoctor } from "./doctor";
import { runMcp } from "./mcp";
import { resolveCreds } from "./creds";
import { detectTooling, AGENT_IDS } from "./agents";
import { readLink } from "./project";
import { runUnlink } from "./unlink";
import { describeClaimable, lookUpClaimable, newClaimLink, claimableRecord } from "./claimable";
import { RealRunner, type Runner } from "./runner";
import { HydraApi, type FetchFn } from "./api";
import { resolveRef, withRefInText } from "./ref";

export const VERSION = "0.3.9";

type Flags = Record<string, string | boolean>;

const BOOLEAN = new Set(["json", "yes", "help", "version", "force", "key-from-env", "no-sdk", "no-browser", "revoke", "claimable", "account", "plugin"]);
const SHORT: Record<string, string> = { y: "yes", h: "help", v: "version" };

export function parseArgs(argv: string[]): { cmd?: string; flags: Flags; rest: string[] } {
  const flags: Flags = {};
  const rest: string[] = [];
  let cmd: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      rest.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      if (BOOLEAN.has(k)) flags[k] = v === undefined ? true : v !== "false";
      else if (v !== undefined) flags[k] = v;
      else if (i + 1 < argv.length && !argv[i + 1]!.startsWith("-")) flags[k] = argv[++i]!;
      else flags[k] = true;
    } else if (a.startsWith("-") && a.length > 1) {
      for (const ch of a.slice(1)) flags[SHORT[ch] ?? ch] = true;
    } else if (!cmd) cmd = a;
    else rest.push(a);
  }
  return { cmd, flags, rest };
}

/** login: the user has not approved yet; init: they have not chosen how to start. Not 0, so `a && b` does not go on. */
const EXIT_PENDING = 2;

const CHOICES = {
  claimable: { label: "Try it now, no sign-up", description: "A claimable database. It is deleted at a deadline unless you claim it." },
  account: { label: "Use my HydraDB account", description: "Opens one sign-in. Also creates an account if you don't have one." },
} as const;

/** The better way on comes first: without a database yet, trying it; after one was lost, the account. */
function choiceOrder(q: StartChoice): ("claimable" | "account")[] {
  return q.expired ? ["account", "claimable"] : ["claimable", "account"];
}

/**
 * The command that was run, to run again with more flags. They go before a
 * bare `--`: after it nothing is a flag, so an answer put there is not read.
 */
function commandWith(argv: string[], ...more: string[]): string {
  const end = argv.indexOf("--");
  const at = end === -1 ? argv.length : end;
  return ["npx -y @hydradb/setup@latest", ...argv.slice(0, at).map(shellArg), ...more, ...argv.slice(at).map(shellArg)].join(" ");
}

async function askAtTerminal(q: StartChoice, io: Io): Promise<"claimable" | "account"> {
  const order = choiceOrder(q);
  io.err(`${q.message}\n\n`);
  order.forEach((id, i) => io.err(`  ${i + 1}. ${CHOICES[id].label}${i ? "" : "  (recommended)"}\n     ${CHOICES[id].description}\n`));
  for (let tries = 0; tries < 3; tries++) {
    const answer = (await io.prompt!("\nYour choice [1]: "))?.trim();
    if (answer === undefined) break;
    if (answer === "" || answer === "1") return order[0]!;
    if (answer === "2") return order[1]!;
    io.err("Type 1 or 2.\n");
  }
  throw new InitError("Nothing was chosen, and nothing was changed.");
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The person's own address for the claim link. Without it no database is
 * made: Enter, or a closed terminal, ends the setup with nothing changed.
 * Only asked of a person at a terminal, never of an agent running with -y.
 */
async function askClaimEmail(io: Io): Promise<string> {
  io.err("\nA claimable database is yours: HydraDB emails you the claim link, and only you can claim it.\n");
  for (let tries = 0; tries < 3; tries++) {
    const answer = (await io.prompt!("\nYour email address: "))?.trim();
    if (!answer) break;
    if (EMAIL_SHAPE.test(answer)) return answer;
    io.err("That doesn't look like an email address. Type it again.\n");
  }
  throw new InitError("No email address, so no database was made and nothing was changed. Run the same command again with your address, or sign in with `npx -y @hydradb/setup@latest login` to use a HydraDB account instead.");
}

/** One line from the person at the terminal; undefined when they close it. */
async function promptLine(text: string): Promise<string | undefined> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await Promise.race([rl.question(text), new Promise<undefined>((resolve) => rl.once("close", () => resolve(undefined)))]);
  } catch {
    return undefined; // Ctrl-C
  } finally {
    rl.close();
  }
}

/** An argument as it can be pasted into a shell. */
const shellArg = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);

const HELP = `hydradb ${VERSION}: set up HydraDB in this project and in your coding agent

Usage: npx -y @hydradb/setup@latest <command> [options]

Commands:
  login     Sign in through your browser; saves the CLI login to ~/.hydradb/config.json.
            Without a browser here (cloud agent, SSH) it prints a link and a code to
            approve on any device; run it again to finish (exit code 2 until approved)
  init      Link this folder to a database, create a key for this folder and write it to
            .env.local, install the SDK and HydraDB for your agent
            (--agent ${AGENT_IDS.join("|")})
  doctor    Check the key and database, and store then recall a first memory
  status    Show what's linked here and who is signed in
  mcp       Start the HydraDB MCP server with this folder's key (fallback for agents
            that can't use the hosted server with browser sign-in)
  claim     Get a link with which a person makes this folder's claimable database
            theirs. The link before it stops working
  unlink    Revoke this folder's own key and remove it from .env.local (the
            computer stays signed in; other folders keep working)
  logout    Remove the CLI login from this computer (--revoke also revokes the
            folder keys it made, and the login key)

Options:
  --agent <id>          init: which agent to set up
  --workspace <id>      login/init: workspace from the dashboard prompt
  --database <name>     login/init: database from the dashboard prompt
  --collection <name>   init: default collection
  --goal <goal>         init: agent|knowledge|coding|explore (coding skips the SDK)
  --claimable           init: without an account, use a claimable database; it is
                        deleted at a deadline unless a person claims it
  --email <address>     init --claimable, claim: only this person can claim the
                        database, and the link is emailed to them too. It is
                        the person's own address, so it is asked of them, not
                        guessed. init --claimable makes no database without it
  --ref <id>            optional referral id (or HYDRADB_REF). Appended to
                        sign-up, sign-in and claim links the tool prints. A
                        value that is not a short id is ignored. --ref with
                        no id is an error
  --account             init: use the HydraDB account (sign in first)
  --plugin              init: the agent has a HydraDB plugin; also write the key
                        file it reads (.hydradb-plugin.local.json, kept out of git)
  --key-from-env        init: cloud agents; use HYDRADB_API_KEY from the environment, write no key
  --no-sdk              init: don't install the SDK
  --dir <path>          init/doctor/status: project folder (default: current folder)
  --force               init: allow $HOME, replace existing values (and rotate this
                        folder's key); login: sign in again even if already signed in
  --no-browser          login: print a link and a code instead of opening a browser
  --timeout <seconds>   login: how long to wait for approval (default 300)
  --dashboard-url <u>   override https://dashboard.hydradb.com
  --base-url <u>        override https://api.hydradb.com
  -y, --yes             never prompt
  --json                machine-readable output
`;

export type Io = {
  env: Env;
  cwd: string;
  out: (s: string) => void;
  err: (s: string) => void;
  runner: Runner;
  fetchFn: FetchFn;
  isTTY: boolean;
  /** Asks the person at the terminal for one line. */
  prompt?: (text: string) => Promise<string | undefined>;
};

const str = (v: string | boolean | undefined) => (typeof v === "string" ? v : undefined);

export async function run(argv: string[], io: Io): Promise<number> {
  const { cmd, flags } = parseArgs(argv);
  const json = flags.json === true;
  // A bad --ref or HYDRADB_REF is ignored: output and requests stay as they are today.
  const ref = resolveRef(flags.ref, io.env.HYDRADB_REF);
  const out = (s: string) => io.out(withRefInText(s, ref));
  const writeErr = (s: string) => io.err(withRefInText(s, ref));
  const emit = (human: string, obj: unknown) => out(json ? JSON.stringify(obj, null, 2) + "\n" : human + "\n");
  const fail = (message: string, code = 1) => {
    if (json) out(JSON.stringify({ ok: false, error: message }, null, 2) + "\n");
    else writeErr(`hydradb: ${message}\n`);
    return code;
  };
  // --ref with no id is a usage error. A bad id is ignored, so setup stays as it is today.
  if (flags.ref !== undefined && (typeof flags.ref !== "string" || !flags.ref.trim())) {
    return fail("--ref needs an id, like --ref 0193f2a1-7c3e-7b2a-9d4f-1a2b3c4d5e6f. Nothing was changed.");
  }
  // Without its address, the link would be for anyone: not what was asked.
  if (flags.email !== undefined && !str(flags.email)?.trim()) return fail("--email needs an address, like --email name@example.com. Nothing was changed.");
  if (flags.version) {
    io.out(VERSION + "\n");
    return 0;
  }
  if (!cmd || flags.help || cmd === "help") {
    io.out(HELP);
    return cmd || flags.help ? 0 : 1;
  }
  const dir = path.resolve(io.cwd, str(flags.dir) ?? ".");
  const home = homeDir(io.env);
  const timeoutS = Number(str(flags.timeout));
  const loginOptions = (force: boolean): LoginOptions => ({
      force,
      env: io.env,
      fetchFn: io.fetchFn,
      runner: io.runner,
      log: (l) => writeErr(l + "\n"),
      dashboardFlag: str(flags["dashboard-url"]),
      baseFlag: str(flags["base-url"]),
      workspaceId: str(flags.workspace),
      database: str(flags.database),
      noBrowser: flags["no-browser"] === true,
      interactive: io.isTTY && !json,
      timeoutMs: Number.isFinite(timeoutS) && timeoutS > 0 ? timeoutS * 1000 : undefined,
    });
  const doLogin = (force = false) => {
    const o = loginOptions(force);
    return login({ ...o, startWaiter: o.interactive ? undefined : () => spawnWaiter(io.env) });
  };

  // With no terminal, or with --json, an agent reads the output before the person does.
  const viaAgent = !io.isTTY || json;

  try {
    switch (cmd) {
      case "login": {
        if (io.env[WAITER_ENV]) {
          await runWaiter(loginOptions(flags.force === true));
          return 0;
        }
        const cfg = await doLogin(flags.force === true);
        emit(`Signed in${cfg.email ? ` as ${cfg.email}` : ""}${cfg.workspace_name ? ` (${cfg.workspace_name})` : ""}. Saved to ${display(configFile(io.env), home, dir)} (key not displayed).`, {
          ok: true,
          email: cfg.email,
          workspace_id: cfg.workspace_id,
          workspace_name: cfg.workspace_name,
          database: cfg.database,
          config: display(configFile(io.env), home, dir),
        });
        return 0;
      }
      case "init": {
        const interactive = io.isTTY && !json && flags.yes !== true;
        const say = (l: string) => writeErr(l + "\n");
        const r = await runInit({
          dir,
          home,
          env: io.env,
          runner: io.runner,
          fetchFn: io.fetchFn,
          agent: str(flags.agent),
          workspace: str(flags.workspace),
          database: str(flags.database),
          collection: str(flags.collection),
          keyFromEnv: flags["key-from-env"] === true,
          noSdk: flags["no-sdk"] === true,
          goal: str(flags.goal),
          force: flags.force === true,
          baseFlag: str(flags["base-url"]),
          // An agent driving init with -y/--json can't approve a browser it
          // didn't open: it must run `login` itself, where the link is printed.
          loginIfNeeded: interactive ? doLogin : undefined,
          claimable: flags.claimable === true,
          email: str(flags.email),
          ref,
          account: flags.account === true,
          plugin: flags.plugin === true,
          ask: interactive && io.prompt ? (q) => askAtTerminal(q, io) : undefined,
          askEmail: interactive && io.prompt ? () => askClaimEmail(io) : undefined,
          viaAgent,
          log: say,
        });
        emit(formatInit(r, readLogin(io.env)?.workspace_name), r);
        return 0;
      }
      case "doctor": {
        const r = await runDoctor({ dir, env: io.env, fetchFn: io.fetchFn, baseFlag: str(flags["base-url"]), viaAgent });
        emit(formatDoctor(r), r);
        return r.ok ? 0 : 1;
      }
      case "status": {
        const c = resolveCreds(dir, io.env, str(flags["base-url"]));
        const lg = readLogin(io.env);
        const link = readLink(dir);
        const tooling = detectTooling(dir, home);
        // Only for a key this computer knows as a claimable one: status stays offline otherwise.
        const known = claimableRecord(io.env, c.apiKey);
        const temp = known && !known.claimed_by ? await lookUpClaimable(new HydraApi(c.baseUrl, c.apiKey!, io.fetchFn), io.env, c.apiKey!) : undefined;
        const tempLines = !temp ? [] : temp.state === "expired" ? ["This database was deleted because nobody claimed it. Run init again for a new start."] : describeClaimable(temp, viaAgent);
        const obj = {
          ok: true,
          signed_in: !!lg,
          email: lg?.email,
          workspace_id: link?.workspace_id ?? lg?.workspace_id,
          linked_database: link?.database,
          database: c.database,
          key: maskKey(c.apiKey),
          key_from: c.from.apiKey,
          key_withheld: c.blocked,
          base_url: c.baseUrl,
          ...(temp ? { claimable: { status: temp.state, expires_at: temp.record?.expires_at, claim_url: temp.record?.claim_url, claim_email: temp.record?.claim_email, claimed_by: temp.record?.claimed_by, tell_user: tempLines } } : {}),
          agents: tooling,
          project_keys: signIns(lg).flatMap((si) => si.project_keys ?? []).map((k) => ({ api_key_id: k.api_key_id, label: k.label, folder: display(k.folder, home, dir), created_at: k.created_at })),
        };
        emit(
          [
            `Signed in: ${lg ? `yes${lg.email ? ` (${lg.email})` : ""}` : "no"}`,
            `Folder linked: ${link ? `${link.database}${link.workspace_id ? ` in ${link.workspace_id}` : ""}` : "no (run init)"}`,
            `Key: ${maskKey(c.apiKey)}${c.from.apiKey ? ` from ${c.from.apiKey}` : ""}${c.blocked ? `\n  ${c.blocked}` : ""}`,
            ...tempLines,
            `API: ${c.baseUrl}`,
            `Agent tooling found: ${tooling.length ? tooling.join(", ") : "none"}`,
            `Folder keys made on this computer: ${obj.project_keys.length ? "" : "none"}`,
            ...obj.project_keys.map((k) => `  - "${k.label}" (${k.folder})`),
          ].join("\n"),
          obj,
        );
        return 0;
      }
      case "claim": {
        const c = resolveCreds(dir, io.env, str(flags["base-url"]));
        if (!c.apiKey || c.from.apiKey === "login") return fail("This folder has no HydraDB key of its own, so there is nothing to claim. Run claim in the folder with the claimable database.");
        const r = await newClaimLink(new HydraApi(c.baseUrl, c.apiKey, io.fetchFn), io.env, c.apiKey, viaAgent, str(flags.email));
        if (!r.ok) return fail(r.message);
        emit(r.message, r);
        return 0;
      }
      case "mcp":
        return await runMcp(dir, io.env, io.err);
      case "unlink": {
        const r = await runUnlink({ dir, env: io.env, fetchFn: io.fetchFn, baseFlag: str(flags["base-url"]) });
        emit(r.message, r);
        return r.ok ? 0 : 1;
      }
      case "logout": {
        const lg = readLogin(io.env);
        if (!lg) {
          emit("Not signed in.", { ok: true, removed: false, revoked: [] });
          return 0;
        }
        const all = signIns(lg);
        const keys = all.flatMap((si) => si.project_keys ?? []);
        const lines: string[] = [];
        const revoked: { api_key_id: string; label: string; ok: boolean; error?: string }[] = [];
        if (flags.revoke === true) {
          // Each sign-in revokes its own folder keys, then itself. A sign-in
          // whose folder keys aren't all revoked keeps its key (the only way to
          // revoke them later) and stays saved, so the command can be rerun.
          const left: SignIn[] = [];
          for (const si of all) {
            const api = new HydraApi(signInBase(io.env, str(flags["base-url"]), si), si.api_key, io.fetchFn);
            const live: ProjectKeyRecord[] = [];
            for (const k of si.project_keys ?? []) {
              const r = await api.revokeKey(k.api_key_id);
              const ok = r.ok || r.error.status === 404;
              revoked.push({ api_key_id: k.api_key_id, label: k.label, ok, error: r.ok ? undefined : r.error.explain });
              lines.push(`${ok ? "✓" : "✗"} revoked "${k.label}"${ok ? "" : `: ${r.ok ? "" : r.error.explain}`}`);
              if (!ok) live.push(k);
            }
            if (live.length) {
              left.push({ ...si, project_keys: live });
              continue;
            }
            const selfId = keyIdOf(si.api_key);
            if (!selfId) continue;
            const r = await api.revokeKey(selfId);
            const ok = r.ok || r.error.status === 404;
            revoked.push({ api_key_id: selfId, label: "HydraDB setup login", ok, error: r.ok ? undefined : r.error.explain });
            lines.push(`${ok ? "✓" : "✗"} revoked the ${si === all[0] ? "" : "earlier "}login key${ok ? "" : `: ${r.ok ? "" : r.error.explain}`}`);
            if (!ok) left.push({ ...si, project_keys: [] });
          }
          if (left.length) {
            const [first, ...rest] = left;
            writeLogin(io.env, rest.length ? { ...first!, previous: rest } : first!);
            lines.push("", "Still signed in on this computer, so the keys above that failed can be revoked: run `npx -y @hydradb/setup@latest logout --revoke` again.");
            emit(lines.join("\n"), { ok: false, removed: false, revoked, project_keys: left.flatMap((si) => si.project_keys ?? []).map((k) => ({ api_key_id: k.api_key_id, label: k.label, folder: k.folder })) });
            return 1;
          }
        }
        const del = deleteLogin(io.env);
        if (del.error) {
          lines.push(`Could not remove ${display(configFile(io.env), home, dir)} (${del.error}). You are still signed in on this computer; delete that file yourself.`);
          emit(lines.join("\n"), { ok: false, removed: false, error: del.error, revoked });
          return 1;
        }
        lines.push("Signed out on this computer.");
        if (flags.revoke !== true) {
          if (keys.length) {
            lines.push("", "These folder keys made on this computer still work:");
            for (const k of keys) lines.push(`  - "${k.label}" (${display(k.folder, home, dir)})`);
            lines.push(`Revoke them in the dashboard under API keys (they're labelled '<folder> on <computer>'), or sign in again and run \`npx -y @hydradb/setup@latest logout --revoke\`.`);
          }
          lines.push("The login key itself stays valid until you revoke it under API keys → MCP sessions (\"HydraDB setup\").");
        }
        emit(lines.join("\n"), { ok: true, removed: del.removed, revoked, project_keys: keys.map((k) => ({ api_key_id: k.api_key_id, label: k.label, folder: k.folder })) });
        return 0;
      }
      default:
        return fail(`unknown command "${cmd}". Run \`npx @hydradb/setup --help\`.`);
    }
  } catch (err) {
    if (err instanceof LoginPending) {
      const { link, user_code, expires_at } = err.request;
      const next = "The link and the code are for the user, who can approve on any device. The same login command, run again, waits for their approval and finishes the sign-in.";
      if (json) out(JSON.stringify({ ok: false, pending: true, link, code: user_code, expires_at: new Date(expires_at).toISOString(), next }, null, 2) + "\n");
      else writeErr(`Not approved yet. ${next}\n`);
      return EXIT_PENDING;
    }
    if (err instanceof WindowPending) {
      const next = "A browser window is open for the user to approve in. The same login command, run again after that, finishes the sign-in without opening another window. If no window appeared, --no-browser gives a link and a code instead.";
      if (json) out(JSON.stringify({ ok: false, pending: true, next }, null, 2) + "\n");
      else writeErr(`Not approved yet. ${next}\n`);
      return EXIT_PENDING;
    }
    if (err instanceof StartChoice) {
      // A claimable database needs the person's email, so its command has
      // the place for it. With nobody to ask there is no way on: both ways
      // need the person.
      const commands = { claimable: [commandWith(argv, "--claimable", "--email <their email address>")], account: ["npx -y @hydradb/setup@latest login", commandWith(argv)] };
      const options = choiceOrder(err).map((id, i) => ({ ...CHOICES[id], recommended: i === 0, commands: commands[id] }));
      const next = "The choice is the user's, and each answer has its command above. A claimable database needs their email address, so ask them for it too: it is theirs to give, not to be guessed. When nobody can answer, stop here and tell them HydraDB is waiting for one of the two.";
      if (json) out(JSON.stringify({ ok: false, choose: true, question: err.message, options, next }, null, 2) + "\n");
      else {
        writeErr([err.message, "", ...options.flatMap((o, i) => [`  ${i + 1}. ${o.label}${o.recommended ? "  (recommended)" : ""}`, `     ${o.description}`, ...o.commands.map((c) => `     $ ${c}`)]), "", next, ""].join("\n"));
      }
      return EXIT_PENDING;
    }
    if (err instanceof EmailNeeded) {
      const command = commandWith(argv, "--email <their email address>");
      const next = "Ask the user for their email address and run the command with it. A guessed or made-up address locks them out of their own database, and HydraDB refuses the obvious ones. If nobody is there to ask, stop here and tell them HydraDB is waiting for their email address. Nothing was changed.";
      if (json) out(JSON.stringify({ ok: false, needs: "email", question: err.message, command, next }, null, 2) + "\n");
      else writeErr([err.message, "", `  $ ${command}`, "", next, ""].join("\n"));
      return EXIT_PENDING;
    }
    const msg = err instanceof InitError ? err.message : (err as Error).message || String(err);
    return fail(msg);
  }
}

export function main(argv: string[]): Promise<number> {
  return run(argv, {
    env: process.env,
    cwd: process.cwd(),
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
    runner: new RealRunner(),
    fetchFn: fetch,
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    prompt: promptLine,
  });
}
