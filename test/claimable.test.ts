import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { run, VERSION } from "../src/cli";
import { deviceId, writeLogin } from "../src/config";
import { resolveCreds } from "../src/creds";
import { FakeRunner, RealRunner, type Runner } from "../src/runner";
import { CLIENT, explainError } from "../src/api";
import { describeClaimable } from "../src/claimable";
import { sandbox, fakeFetch, read, write, KEY } from "./helpers";

const TKEY = "hdb_live_TEMP0001.tempsecrettempsecret1111";
const NEWKEY = "hdb_live_TEMP0002.tempsecrettempsecret2222";
const FOLDER_KEY = "hdb_live_PROJ0001.projsecretprojsecret7777";
const LINK = "https://dashboard.hydradb.com/claim#link-one";
const DAY = 24 * 60 * 60_000;
const inDays = (d: number) => new Date(Date.now() + d * DAY).toISOString();

type Reply = { status: number; body: unknown };
const refusal = (status: number, code: string, detail: Record<string, unknown> = {}): Reply => ({
  status,
  body: { success: false, error: { code, message: `server says ${code}` }, detail: { error_code: code, ...detail } },
});

/** A HydraDB with claimable databases. `on` replaces single answers. */
function server(on: { create?: Reply | "lost"; current?: Reply; link?: Reply } = {}) {
  const bodies: Record<string, unknown>[] = [];
  const linkBodies: Record<string, unknown>[] = [];
  let made = 0;
  const ff = fakeFetch({
    "POST /databases/claimable": (_u, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (on.create && on.create !== "lost" && on.create.status === 404) return on.create;
      if (body.database === "?") return refusal(400, "BAD_REQUEST");
      bodies.push(body);
      if (on.create === "lost") throw new Error("socket hang up");
      if (on.create) return on.create;
      made++;
      return {
        status: 201,
        body: {
          database: body.database ?? "my-first-db", api_key: made === 1 ? TKEY : NEWKEY, api_key_id: "x", workspace_id: `tmp${made}`, claim_url: made === 1 ? LINK : `${LINK}-${made}`,
          expires_at: inDays(30), delete_if_empty_at: inDays(10), limits: { usage_micros: 25_000_000, days: 30, databases: 1, daily_queries: 200, daily_thinking_queries: 20 },
        },
      };
    },
    "GET /databases/claimable": () => on.current ?? { status: 200, body: { status: "live", database: "support-bot", expires_at: inDays(30), documents: 0, memories: 0 } },
    "POST /databases/claimable/link": (_u, init) => {
      linkBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return on.link ?? { status: 200, body: { database: "support-bot", claim_url: `${LINK}-new`, expires_at: inDays(30) } };
    },
    "GET /databases/status": () => ({ status: 200, body: { data: { infra: { ready_for_ingestion: true } } } }),
    "GET /databases": () => ({ status: 200, body: { data: {} } }),
    "POST /cli/keys": () => ({ status: 201, body: { data: { api_key_id: "hdb_live_PROJ0001", full_api_key: FOLDER_KEY, label: "app on mbp" } } }),
  });
  return { ...ff, bodies, linkBodies, creates: () => bodies.length };
}

type S = ReturnType<typeof sandbox>;
async function cli(s: S, argv: string[], fetchFn: ReturnType<typeof server>["fn"], o: { answers?: (string | undefined)[]; runner?: Runner } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const answers = [...(o.answers ?? [])];
  const code = await run(argv, {
    env: s.env, cwd: s.dir, out: (x) => out.push(x), err: (x) => err.push(x), runner: o.runner ?? new FakeRunner(), fetchFn,
    isTTY: !!o.answers, prompt: async () => answers.shift(),
  });
  const all = out.join("") + err.join("");
  for (const secret of [TKEY, NEWKEY, FOLDER_KEY, KEY]) assert.ok(!all.includes(secret), "a key was printed");
  return { code, out: out.join(""), err: err.join(""), all };
}

const envFile = (s: S) => read(path.join(s.dir, ".env.local"));
const records = (s: S) => JSON.parse(read(path.join(s.env.HYDRADB_CONFIG_DIR!, "claimable.json"))) as Record<string, { claim_url?: string; claimed_by?: string; database: string }>;
const signIn = (s: S) =>
  writeLogin(s.env, { version: 1, api_key: KEY, api_key_source: "cli", base_url: "https://api.hydradb.com", dashboard_url: "https://dashboard.hydradb.com", workspace_id: "ws1", workspace_name: "W", database: "db1", email: "ada@example.com", created_at: "x" });
const start = ["init", "-y", "--agent", "codex", "--database", "support-bot"];

async function withClaimable(t: { after: (f: () => void) => void }): Promise<S> {
  const s = sandbox();
  t.after(s.cleanup);
  const r = await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], server().fn);
  assert.equal(r.code, 0, r.all);
  return s;
}

test("not signed in, run by an agent: it gets the question and both commands, and nothing is made", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const ff = server();
  const r = await cli(s, [...start, "--json"], ff.fn);
  assert.equal(r.code, 2);
  const q = JSON.parse(r.out);
  assert.deepEqual(q.options.map((o: { label: string; recommended: boolean }) => [o.label, o.recommended]), [["Try it now, no sign-up", true], ["Use my HydraDB account", false]]);
  // Both ways need the person, so there is no command for when nobody answers.
  assert.equal(q.if_nobody_answers, undefined);
  // The claimable way has the place for the person's email in its command.
  assert.deepEqual(q.options[0].commands, ["npx -y @hydradb/setup@latest init -y --agent codex --database support-bot --json --claimable --email <their email address>"]);
  assert.match(q.next, /A claimable database needs their email address, so ask them for it too: it is theirs to give, not to be guessed/);
  assert.deepEqual(q.options[1].commands[0], "npx -y @hydradb/setup@latest login");
  assert.equal(ff.creates(), 0);
  assert.deepEqual(fs.readdirSync(s.dir), []);
  const human = await cli(s, start, server().fn);
  assert.match(human.err, /When nobody can answer, stop here and tell them HydraDB is waiting for one of the two/);
  assert.doesNotMatch(human.err, /--no-email/);
});

test("a folder name with a quote or a space survives in the suggested command", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const odd = path.join(s.dir, "it's here");
  fs.mkdirSync(odd);
  const r = await cli(s, ["init", "-y", "--json", "--dir", odd], server().fn);
  assert.ok(JSON.parse(r.out).options[0].commands[0].includes(`'${odd.replace(/'/g, "'\\''")}'`), r.out);
});

test("--claimable: key in the env file, link outside the project, both private, agent on the folder's key", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const ff = server();
  const r = await cli(s, [...start, "--claimable", "--email", "sam@acme.com", "--json"], ff.fn);
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(ff.bodies, [{ database: "support-bot", email: "sam@acme.com" }]);
  assert.ok(ff.calls.filter((c) => c.method === "POST").every((c) => !c.headers.Authorization), "no key sent to make one");
  assert.match(envFile(s), new RegExp(`^HYDRADB_API_KEY=${TKEY.replace(".", "\\.")}$`, "m"));
  assert.match(envFile(s), /^HYDRADB_DATABASE=support-bot$/m);
  assert.match(read(path.join(s.dir, ".gitignore")), /^\.env\.local$/m);
  assert.deepEqual(JSON.parse(read(path.join(s.dir, ".hydradb"))), { workspace_id: "tmp1", database: "support-bot" });
  for (const f of fs.readdirSync(s.dir, { recursive: true, withFileTypes: true })) {
    if (f.isFile()) assert.ok(!read(path.join(f.parentPath, f.name)).includes("claim#"), `${f.name} has the claim link`);
  }
  const saved = path.join(s.env.HYDRADB_CONFIG_DIR!, "claimable.json");
  if (process.platform !== "win32") assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
  assert.ok(!read(saved).includes("tempsecret"), "no key secret in the record");
  // The hosted MCP server signs in to an account; this folder has none.
  const toml = read(path.join(s.dir, ".codex", "config.toml"));
  assert.match(toml, /\[mcp_servers\.hydradb-claimable\]\ncommand = "npx"/);
  assert.ok(!fs.existsSync(path.join(s.home, ".codex", "config.toml")));
  assert.match(read(path.join(s.dir, "AGENTS.md")), /Before deploying/);
  const obj = JSON.parse(r.out);
  assert.equal(obj.claimable.status, "created");
  assert.equal(obj.claimable.claim_url, LINK);
  assert.match(obj.claimable.tell_user.join("\n"), /30 days left[\s\S]*claim#link-one[\s\S]*This link belongs to the user, who may not see this output/);
});

test("the human output names the deadline, the link and what the server includes", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const r = await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], server().fn);
  assert.match(r.out, /✓ Claimable database created: support-bot/);
  assert.match(r.out, /HYDRADB_API_KEY in \.env\.local: the claimable database's key \(not displayed\)/);
  assert.match(r.out, /This link belongs to the user, who may not see this output\. Anyone who has it can claim the database, so it doesn't belong in code/);
  assert.match(r.out, /Included: \$25\.00 of usage, 200 searches a day \(20 in thinking mode\)/);
});

test("a person at their own terminal isn't told to show the link to a user", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const r = await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], server().fn, { answers: [] });
  assert.match(r.out, /claim#link-one/);
  assert.match(r.out, /Anyone who has it can claim the database/);
  assert.doesNotMatch(r.out, /the user/);
});

test("a computer names itself when it asks for one, always the same way, and nowhere else", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const ff = server();
  const other = path.join(s.home, "other-app");
  fs.mkdirSync(other);
  await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], ff.fn);
  await cli({ ...s, dir: other }, [...start, "--claimable", "--email", "sam@acme.com"], ff.fn);
  const sent = ff.calls.filter((c) => c.method === "POST" && c.url.pathname === "/databases/claimable").map((c) => c.headers["X-HydraDB-Device"]);
  assert.equal(sent.length, 2);
  assert.match(sent[0]!, /^[0-9a-f]{32}$/);
  assert.equal(sent[1], sent[0]);
  assert.ok(ff.calls.filter((c) => c.url.pathname !== "/databases/claimable").every((c) => !c.headers["X-HydraDB-Device"]));
  const file = path.join(s.env.HYDRADB_CONFIG_DIR!, "device");
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.writeFileSync(file, "not an id\n");
  assert.equal(deviceId(s.env), undefined, "a damaged file never becomes an id");
});

test("every agent id gets a setup that needs no account", async (t) => {
  for (const agent of ["claude-code", "codex", "cursor", "vscode", "copilot-cli", "copilot-agent", "windsurf", "gemini", "openclaw", "generic"]) {
    const s = sandbox(); t.after(s.cleanup);
    const r = await cli(s, ["init", "-y", "--agent", agent, "--claimable", "--email", "sam@acme.com"], server().fn, { runner: new FakeRunner(["gemini"]) });
    assert.equal(r.code, 0, r.all);
    const files = [s.dir, s.home].flatMap((d) => fs.readdirSync(d, { recursive: true, withFileTypes: true })).filter((f) => f.isFile() && /mcp|config\.toml|settings/.test(f.name));
    // A server that is switched off needs nothing.
    for (const f of files) assert.ok(!read(path.join(f.parentPath, f.name)).replace(/url = .*\nenabled = false/, "").includes("https://mcp.hydradb.com"), `${agent}: ${f.name} needs an account`);
    if (agent !== "copilot-agent") assert.doesNotMatch(r.out, /Authenticate|approve/i, agent);
  }
});

test("at a terminal: Enter or 1 is the claimable one, 2 is the account, anything else asks again, closing it changes nothing", async (t) => {
  for (const choice of [[""], ["1"], ["maybe", " 1 "]]) {
    const s = sandbox(); t.after(s.cleanup);
    // The claimable one then asks whose it is.
    const r = await cli(s, ["init"], server().fn, { answers: [...choice, "sam@acme.com"] });
    assert.equal(r.code, 0, r.all);
    assert.match(r.err, /1\. Try it now, no sign-up {2}\(recommended\)[\s\S]*2\. Use my HydraDB account/);
    assert.match(envFile(s), /HYDRADB_DATABASE=my-first-db/);
  }
  for (const answers of [[undefined], ["x", "y", "z"]]) {
    const s = sandbox(); t.after(s.cleanup);
    const ff = server();
    const r = await cli(s, ["init"], ff.fn, { answers });
    assert.equal(r.code, 1);
    assert.equal(ff.creates(), 0);
    assert.deepEqual(fs.readdirSync(s.dir), []);
  }
});

test("a server without claimable databases: no question, the sign-in as before", async (t) => {
  for (const reply of [refusal(404, "NOT_FOUND"), refusal(404, "CLAIMABLE_DATABASES_OFF")]) {
    const s = sandbox(); t.after(s.cleanup);
    const r = await cli(s, [...start, "--json"], server({ create: reply }).fn);
    assert.equal(r.code, 1);
    assert.match(JSON.parse(r.out).error, /Not signed in\. Run `npx -y @hydradb\/setup@latest login` first/);
  }
});

test("asked for one that can't be had: says why, how to go on with an account, and saves nothing", async (t) => {
  const until = { resets_at: "2026-12-17T12:05:00Z", sign_up_url: "https://dashboard.hydradb.com/sign-up" };
  for (const [reply, why, maybe] of [
    [refusal(404, "CLAIMABLE_DATABASES_OFF"), /doesn't offer them/, false],
    [refusal(404, "NOT_FOUND"), /doesn't offer them/, false],
    [refusal(429, "CLAIMABLE_DATABASES_FULL", { limit: "day" }), /none are left for now/, false],
    [refusal(429, "CLAIMABLE_DATABASES_FULL", { limit: "device", ...until }), /this computer has made all it can today\. The next one can be made on .*December.*\. To go on now, sign up for a free account \(https:\/\/dashboard\.hydradb\.com\/sign-up\)/, false],
    [refusal(429, "CLAIMABLE_DATABASES_FULL", { limit: "network_hour", ...until }), /your network \(everyone who shares your IP address\) has made all it can in one hour\. The next one can be made on .*December/, false],
    [refusal(429, "CLAIMABLE_DATABASES_FULL", { limit: "network_day", ...until }), /has made all it can in 24 hours\. The next one/, false],
    [refusal(429, "CLAIMABLE_DATABASES_FULL", { limit: "email", ...until }), /this email address already has a claimable database that nobody has claimed, and a person can have one at a time\. Claim that one with the link HydraDB emailed to the address .*\. Unclaimed, it is deleted on .*December.*, and another can be made then\. To go on now, sign up/, false],
    [refusal(429, "RATE_LIMITED"), /too many requests/, false],
    [refusal(503, "SERVICE_UNAVAILABLE"), /couldn't make one/, false],
    [{ status: 502, body: "bad gateway" }, /didn't confirm/, true],
    [{ status: 201, body: {} }, /didn't confirm/, true],
  ] as [Reply, RegExp, boolean][]) {
    const s = sandbox(); t.after(s.cleanup);
    const ff = server({ create: reply });
    const r = await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], ff.fn);
    assert.equal(r.code, 1);
    assert.match(r.err, why);
    assert.match(r.err, /setup@latest login/);
    assert.equal(/made anyway/.test(r.err), maybe, r.err);
    assert.ok(!fs.existsSync(path.join(s.dir, ".env.local")) && !fs.existsSync(path.join(s.env.HYDRADB_CONFIG_DIR!, "claimable.json")));
    assert.ok(ff.calls.filter((c) => c.url.pathname === "/databases/claimable").length === 1, "never sent twice");
  }
});

test("the answer gets lost: one request, no key saved, and it says the create may have happened", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const ff = server({ create: "lost" });
  const r = await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], ff.fn);
  assert.equal(r.code, 1);
  assert.equal(ff.creates(), 1);
  assert.match(r.err, /Could not reach api\.hydradb\.com[\s\S]*made anyway/);
});

test("--plugin through the command: the plugin's file gets the new database's key, git-ignored, never printed", async (t) => {
  const plugin = (s: S) => path.join(s.dir, ".hydradb-plugin.local.json");
  const s = sandbox(); t.after(s.cleanup);
  const ff = server();
  const r = await cli(s, ["init", "-y", "--agent", "generic", "--claimable", "--email", "sam@acme.com", "--plugin"], ff.fn);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(read(plugin(s))), { apiKey: TKEY, tenantId: "my-first-db" });
  assert.match(read(path.join(s.dir, ".gitignore")), /^\.hydradb-plugin\.local\.json$/m);
  assert.match(r.all, /\.hydradb-plugin\.local\.json[^\n]*saves this project's conversations and Markdown files/);
  // Run again in the same folder: no second database, and the file is as it was.
  const again = await cli(s, ["init", "-y", "--agent", "generic", "--claimable", "--email", "sam@acme.com", "--plugin"], ff.fn);
  assert.equal(again.code, 0, again.err);
  assert.equal(ff.creates(), 1);
  assert.deepEqual(JSON.parse(read(plugin(s))), { apiKey: TKEY, tenantId: "my-first-db" });
  // Without an agent there is no plugin to give it to.
  const bare = sandbox(); t.after(bare.cleanup);
  const none = await cli(bare, ["init", "-y", "--claimable", "--email", "sam@acme.com", "--plugin"], server().fn);
  assert.equal(none.code, 1);
  assert.match(none.err, /--plugin goes with --agent/);
  assert.ok(!fs.existsSync(plugin(bare)) && !fs.existsSync(path.join(bare.dir, ".env.local")));
});

test("a blocked network: says which hosts to allow, and that no database was made", async (t) => {
  const tunnel = new TypeError("fetch failed", { cause: new Error("Request was cancelled.", { cause: new Error("Proxy response (403) !== 200 when HTTP Tunneling") }) });
  const dns = new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }) });
  const denied = async () => new Response("Host not in allowlist", { status: 403, headers: { "x-deny-reason": "host_not_allowed" } });
  const cutOff = async () => new Response(new ReadableStream({ start: (c) => c.error(new Error("terminated")) }), { status: 403, headers: { "x-deny-reason": "host_not_allowed" } });
  for (const blocked of [async () => { throw tunnel; }, async () => { throw dns; }, denied, cutOff]) {
    const s = sandbox(); t.after(s.cleanup);
    const r = await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], blocked);
    assert.equal(r.code, 1);
    assert.match(r.err, /Could not reach api\.hydradb\.com\. .*allow \*\.hydradb\.com .*No claimable database was made\./);
    assert.doesNotMatch(r.err, /made anyway|doesn't offer/);
  }
});

test("a refused name is the person's to fix, not a reason to sign in", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const r = await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], server({ create: refusal(400, "BAD_REQUEST") }).fn);
  assert.match(r.err, /No claimable database was made: server says BAD_REQUEST/);
  assert.doesNotMatch(r.err, /login/);
});

test("at a terminal, a full server goes straight on to the sign-in", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const ff = server({ create: refusal(429, "CLAIMABLE_DATABASES_FULL", { limit: "day" }) });
  // The sign-in itself can't finish here: what matters is that it was started.
  const r = await cli(s, ["init", "--claimable", "--email", "sam@acme.com", "--no-browser", "--timeout", "1"], async (u, i) => (u.includes("/oauth/") ? new Response("{}", { status: 400 }) : ff.fn(u, i)), { answers: [] });
  assert.match(r.err, /none are left for now\. Going on with your HydraDB account\./);
  assert.doesNotMatch(r.all, /--email/, "the email only mattered for the claimable database");
  assert.ok(ff.creates() === 1);
  assert.doesNotMatch(r.all, /setup complete/);
});

test("flags that contradict --claimable are refused before anything is made", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  for (const extra of [["--account"], ["--key-from-env"], ["--workspace", "ws1"]]) {
    const ff = server();
    const r = await cli(s, ["init", "-y", "--claimable", "--email", "sam@acme.com", ...extra], ff.fn);
    assert.equal(r.code, 1);
    assert.match(r.err, new RegExp(`can't be used with ${extra[0]}`));
    assert.equal(ff.calls.length, 0);
  }
});

test("--workspace (the dashboard's prompt) means an account: no question", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const r = await cli(s, [...start, "--workspace", "ws1"], server().fn);
  assert.equal(r.code, 1);
  assert.match(r.err, /Not signed in/);
});

test("a key already in the environment is used, not passed over for a new database", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  s.env.HYDRADB_API_KEY = KEY;
  const r = await cli(s, start, server().fn);
  assert.equal(r.code, 1);
  assert.match(r.err, /--key-from-env/);
});

test("an exported key or database that would win over the claimable one stops it, with nothing made", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  for (const [k, v, why] of [["HYDRADB_API_KEY", KEY, /unset HYDRADB_API_KEY/], ["HYDRADB_DATABASE", "other-db", /HYDRADB_DATABASE=other-db.*unset HYDRADB_DATABASE/]] as const) {
    s.env[k] = v;
    const ff = server();
    const r = await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], ff.fn);
    assert.equal(r.code, 1, k);
    assert.match(r.err, why);
    assert.equal(ff.creates(), 0);
    assert.deepEqual(fs.readdirSync(s.dir), []);
    delete s.env[k];
  }
});

test("run again with another key exported: refused; the folder's own key exported is fine", async (t) => {
  const s = await withClaimable(t);
  s.env.HYDRADB_API_KEY = KEY;
  const other = await cli(s, start, server().fn);
  assert.equal(other.code, 1);
  assert.match(other.err, /used before any key in \.env\.local/);
  s.env.HYDRADB_API_KEY = TKEY;
  assert.equal((await cli(s, start, server().fn)).code, 0);
});

test("the folder names another server: the database is made there, where its key will be sent", async (t) => {
  for (const where of ["env file", "login"]) {
    const s = sandbox(); t.after(s.cleanup);
    if (where === "env file") write(path.join(s.dir, ".env.local"), "HYDRADB_BASE_URL=https://staging.example\n");
    else writeLogin(s.env, { version: 1, api_key: KEY, api_key_source: "cli", base_url: "https://staging.example", dashboard_url: "https://d.example", created_at: "x" });
    const ff = server();
    const r = await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], ff.fn);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual([...new Set(ff.calls.map((c) => new URL(c.url).origin))], ["https://staging.example"], where);
    assert.equal(resolveCreds(s.dir, s.env).baseUrl, "https://staging.example");
  }
  const s = sandbox(); t.after(s.cleanup);
  write(path.join(s.dir, ".env.local"), "HYDRADB_BASE_URL=https://staging.example\n");
  const asked = server();
  assert.equal((await cli(s, start, asked.fn)).code, 2);
  assert.ok(asked.calls.every((c) => new URL(c.url).origin === "https://staging.example"), "asked another server whether it has any");
});

test("signed in: uses that account, says which, and mentions the claimable one only where there is one", async (t) => {
  for (const [ff, offered] of [[server(), true], [server({ create: refusal(404, "NOT_FOUND") }), false]] as const) {
    const s = sandbox(); t.after(s.cleanup);
    signIn(s);
    const r = await cli(s, ["init", "-y", "--agent", "codex"], ff.fn);
    assert.equal(r.code, 0, r.all);
    assert.match(r.out, /✓ Using your account: ada@example\.com/);
    assert.equal(/--claimable --force/.test(r.out), offered);
    assert.equal(ff.creates(), 0);
    assert.match(envFile(s), /HYDRADB_API_KEY=hdb_live_PROJ0001/);
  }
});

test("the folder's own key is not replaced by a claimable one without --force", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  write(path.join(s.dir, ".env.local"), `OTHER=1\nHYDRADB_API_KEY=${FOLDER_KEY}\nHYDRADB_DATABASE=db1\n`);
  const ordinary = { current: refusal(404, "NOT_A_CLAIMABLE_DATABASE") };
  const ff = server(ordinary);
  const r = await cli(s, ["init", "-y", "--claimable", "--email", "sam@acme.com"], ff.fn);
  assert.equal(r.code, 1);
  assert.equal(ff.creates(), 0);
  assert.match(envFile(s), /PROJ0001/);
  const forced = await cli(s, ["init", "-y", "--claimable", "--email", "sam@acme.com", "--force"], server(ordinary).fn);
  assert.equal(forced.code, 0, forced.all);
  assert.match(envFile(s), /^OTHER=1\nHYDRADB_API_KEY=hdb_live_TEMP0001/);
  assert.match(forced.out, /key that was in \.env\.local still works/);
});

test("not signed in, but the folder has a working key: it is used as it is; a refused one is reported", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  write(path.join(s.dir, ".env.local"), `HYDRADB_API_KEY=${FOLDER_KEY}\nHYDRADB_DATABASE=db1\n`);
  const ff = server({ current: refusal(404, "NOT_A_CLAIMABLE_DATABASE") });
  const r = await cli(s, ["init", "-y", "--json"], ff.fn);
  assert.equal(r.code, 0, r.all);
  assert.equal(JSON.parse(r.out).key, "existing");
  assert.equal(JSON.parse(r.out).claimable, undefined);
  assert.equal(ff.creates(), 0);
  const bad = await cli(s, ["init", "-y"], server({ current: refusal(401, "UNAUTHORIZED") }).fn);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /was refused[\s\S]*login/);
});

test("run again: the same database with the days left, with or without --claimable", async (t) => {
  const s = await withClaimable(t);
  const before = envFile(s);
  for (const argv of [start, [...start, "--claimable", "--email", "sam@acme.com"]]) {
    const ff = server({ current: { status: 200, body: { status: "live", database: "support-bot", expires_at: inDays(2), documents: 12, memories: 3 } } });
    const r = await cli(s, argv, ff.fn);
    assert.equal(r.code, 0, r.all);
    assert.match(r.out, /✓ Using your claimable database: support-bot/);
    assert.match(r.out, /2 days left[\s\S]*claim#link-one/);
    assert.equal(ff.creates(), 0);
    assert.equal(envFile(s), before);
  }
});

test("last day: says what will be lost", async (t) => {
  const s = await withClaimable(t);
  const ff = server({ current: { status: 200, body: { status: "live", database: "support-bot", expires_at: inDays(0.4), documents: 12, memories: 1 } } });
  for (const argv of [start, ["status"], ["doctor"]]) {
    assert.match((await cli(s, argv, ff.fn)).out, /LAST DAY: this database is deleted on .*, and 12 documents and 1 memory with it/, argv[0]);
  }
});

test("HydraDB can't be reached: still the same database, from what this computer remembers", async (t) => {
  const s = await withClaimable(t);
  const r = await cli(s, start, async () => { throw new Error("offline"); });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /Using your claimable database[\s\S]*30 days left/);
  const st = await cli(s, ["status", "--json"], async () => { throw new Error("offline"); });
  assert.equal(JSON.parse(st.out).claimable.status, "unknown");
});

test("claimed: says who has it once, keeps the key, and the link is forgotten", async (t) => {
  const s = await withClaimable(t);
  const claimed = { current: { status: 200, body: { status: "claimed", database: "support-bot", claimed_by: "a***@example.com" } } };
  const before = envFile(s);
  const r = await cli(s, start, server(claimed).fn);
  assert.match(r.out, /now belongs to a\*\*\*@example\.com\. It no longer expires/);
  assert.doesNotMatch(r.out, /claim#/);
  assert.equal(envFile(s), before);
  assert.doesNotMatch(read(path.join(s.dir, "AGENTS.md")), /claimable until someone claims/);
  assert.equal(Object.values(records(s))[0]!.claim_url, undefined);
  const again = server(claimed);
  assert.doesNotMatch((await cli(s, ["status"], again.fn)).out, /belongs to/);
  // Its place is taken only on purpose.
  const blocked = await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], again.fn);
  assert.equal(blocked.code, 1);
  assert.match(blocked.err, /already belongs to/);
  assert.equal(again.creates(), 0);
});

test("expired, not signed in: the account is recommended now; --claimable starts a new one in its place", async (t) => {
  const s = await withClaimable(t);
  const gone = { current: refusal(401, "CLAIMABLE_DATABASE_EXPIRED") };
  const q = JSON.parse((await cli(s, [...start, "--json"], server(gone).fn)).out);
  assert.match(q.question, /was deleted[\s\S]*files were not touched/);
  assert.deepEqual(q.options.map((o: { label: string }) => o.label), ["Use my HydraDB account", "Try it now, no sign-up"]);
  const ff = server(gone);
  const r = await cli(s, ["init", "-y", "--agent", "codex", "--database", "other", "--claimable", "--email", "sam@acme.com"], ff.fn);
  assert.equal(r.code, 0, r.all);
  assert.match(envFile(s), /HYDRADB_DATABASE=other/, "the old name is replaced with the old key");
  assert.equal(envFile(s).match(/HYDRADB_API_KEY=/g)?.length, 1);
});

test("expired, reported as a view before the key is closed, is expired all the same", async (t) => {
  const s = await withClaimable(t);
  const r = await cli(s, [...start, "--json"], server({ current: { status: 200, body: { status: "expired", database: "support-bot", expires_at: inDays(-1) } } }).fn);
  assert.equal(JSON.parse(r.out).choose, true);
});

test("expired, then signed in: the account's database and key, not the old name", async (t) => {
  const s = await withClaimable(t);
  signIn(s);
  const r = await cli(s, ["init", "-y", "--agent", "codex"], server({ current: refusal(401, "CLAIMABLE_DATABASE_EXPIRED") }).fn);
  assert.equal(r.code, 0, r.all);
  assert.match(envFile(s), /HYDRADB_API_KEY=hdb_live_PROJ0001/);
  assert.match(envFile(s), /HYDRADB_DATABASE=db1/);
  assert.equal(JSON.parse(read(path.join(s.dir, ".hydradb"))).workspace_id, "ws1");
});

test("expired, then the account: the old name in a file read first stops it, with nothing changed", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  signIn(s);
  write(path.join(s.dir, ".env"), `HYDRADB_API_KEY=${TKEY}\n`);
  write(path.join(s.dir, ".env.local"), "HYDRADB_DATABASE=support-bot\n");
  const gone = () => server({ current: refusal(401, "CLAIMABLE_DATABASE_EXPIRED") }).fn;
  const r = await cli(s, ["init", "-y", "--agent", "codex", "--account"], gone());
  assert.equal(r.code, 1);
  assert.match(r.err, /\.env\.local still sets HYDRADB_DATABASE=support-bot/);
  assert.equal(read(path.join(s.dir, ".env")), `HYDRADB_API_KEY=${TKEY}\n`);
  write(path.join(s.dir, ".env.local"), "");
  assert.equal((await cli(s, ["init", "-y", "--agent", "codex", "--account"], gone())).code, 0);
  assert.equal(resolveCreds(s.dir, s.env).database, "db1");
});

test("Codex: the account's server is off in a claimable folder, and on again once the folder moves to the account", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const local = path.join(s.dir, ".codex", "config.toml");
  write(path.join(s.home, ".codex", "config.toml"), '[mcp_servers.hydradb]\nurl = "https://mcp.hydradb.com"\n');
  write(local, 'model = "x"\n');
  assert.equal((await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], server().fn)).code, 0);
  assert.match(read(local), /\[mcp_servers\.hydradb\]\n#.*\nurl = "https:\/\/mcp\.hydradb\.com"\nenabled = false/);
  assert.match(read(path.join(s.dir, "AGENTS.md")), /use the `hydradb-claimable` server/);
  assert.equal(read(path.join(s.home, ".codex", "config.toml")), '[mcp_servers.hydradb]\nurl = "https://mcp.hydradb.com"\n', "other projects keep it");
  signIn(s);
  const r = await cli(s, ["init", "-y", "--agent", "codex", "--account"], server().fn);
  assert.equal(r.code, 0, r.all);
  assert.equal(read(local), 'model = "x"\n');
  assert.doesNotMatch(read(path.join(s.dir, "AGENTS.md")), /hydradb-claimable/);
});

test("Codex: a hydradb server the person made with a command is left alone, because a url would stop Codex from starting", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  write(path.join(s.home, ".codex", "config.toml"), '[mcp_servers.hydradb]\ncommand = "mine"\n');
  assert.equal((await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], server().fn)).code, 0);
  const toml = read(path.join(s.dir, ".codex", "config.toml"));
  assert.match(toml, /hydradb-claimable/);
  assert.doesNotMatch(toml, /\[mcp_servers\.hydradb\]/);
});

test("signed in with a live claimable database here: kept, until --account moves the folder and passes the link on", async (t) => {
  const s = await withClaimable(t);
  signIn(s);
  const kept = await cli(s, start, server().fn);
  assert.match(kept.out, /Using your claimable database/);
  assert.equal(JSON.parse(read(path.join(s.dir, ".hydradb"))).workspace_id, "tmp1");
  const r = await cli(s, ["init", "-y", "--account"], server().fn);
  assert.equal(r.code, 0, r.all);
  assert.match(envFile(s), /HYDRADB_API_KEY=hdb_live_PROJ0001[\s\S]*HYDRADB_DATABASE=db1/);
  assert.match(r.out, /no longer uses support-bot[\s\S]*claim#link-one/);
});

test("claimed, then set up for another workspace: that workspace's key and database, as an ordinary folder", async (t) => {
  const s = await withClaimable(t);
  signIn(s);
  const r = await cli(s, ["init", "-y", "--json", "--agent", "codex", "--workspace", "ws1", "--database", "db1"], server({ current: { status: 200, body: { status: "claimed", database: "support-bot", claimed_by: "a***@example.com" } } }).fn);
  assert.equal(r.code, 0, r.all);
  assert.equal(JSON.parse(r.out).claimable, undefined);
  assert.match(envFile(s), /HYDRADB_API_KEY=hdb_live_PROJ0001[\s\S]*HYDRADB_DATABASE=db1/);
});

test("--account, and the server can't make folder keys: the old key still goes", async (t) => {
  const s = await withClaimable(t);
  signIn(s);
  const ff = server();
  const r = await cli(s, ["init", "-y", "--account"], async (u, i) => (u.endsWith("/cli/keys") ? new Response("{}", { status: 404 }) : ff.fn(u, i)));
  assert.equal(r.code, 0, r.all);
  assert.doesNotMatch(envFile(s), /TEMP0001/);
});

test("claim: a new link each time, remembered in place of the old; nothing to claim is said plainly", async (t) => {
  const s = await withClaimable(t);
  const r = await cli(s, ["claim", "--json"], server().fn);
  assert.equal(JSON.parse(r.out).claim_url, `${LINK}-new`);
  assert.equal(Object.values(records(s))[0]!.claim_url, `${LINK}-new`);
  for (const [link, current, code, says] of [
    [refusal(409, "DATABASE_ALREADY_CLAIMED"), { status: 200, body: { status: "claimed", database: "support-bot", claimed_by: "a***@example.com" } }, 0, /belongs to a\*\*\*@example/],
    [refusal(401, "CLAIMABLE_DATABASE_EXPIRED"), undefined, 1, /was deleted because nobody claimed it/],
    [refusal(404, "NOT_A_CLAIMABLE_DATABASE"), undefined, 1, /isn't claimable/],
    [refusal(404, "NOT_FOUND"), undefined, 1, /has no claimable databases/],
    [refusal(503, "SERVICE_UNAVAILABLE"), undefined, 1, /Try again in a minute/],
  ] as [Reply, Reply | undefined, number, RegExp][]) {
    const a = await cli(s, ["claim"], server({ link, current }).fn);
    assert.equal(a.code, code, a.all);
    assert.match(a.all, says);
  }
  // The sign-in key is never sent to ask.
  const other = sandbox(); t.after(other.cleanup);
  signIn(other);
  const ff = server();
  assert.equal((await cli(other, ["claim"], ff.fn)).code, 1);
  assert.equal(ff.calls.length, 0);
});

test("claim: already claimed is final, even when the owner's name can't be fetched", async (t) => {
  for (const [detail, who] of [[{}, "its new owner"], [{ claimed_by: "a***@example.com" }, "a***@example.com"]] as const) {
    const s = await withClaimable(t);
    const r = await cli(s, ["claim"], server({ link: refusal(409, "DATABASE_ALREADY_CLAIMED", detail), current: refusal(503, "SERVICE_UNAVAILABLE") }).fn);
    assert.equal(r.code, 0, r.all);
    assert.ok(r.out.includes(`now belongs to ${who}. It no longer expires`), r.out);
    assert.doesNotMatch(r.out, /deleted|claim#/);
    const rec = Object.values(records(s))[0]!;
    assert.deepEqual([rec.claimed_by, rec.claim_url], [who, undefined]);
    const later = await cli(s, ["status"], server({ current: refusal(503, "SERVICE_UNAVAILABLE") }).fn);
    assert.doesNotMatch(later.out, /unless someone claims it/);
  }
});

test("claim works in a folder whose record was lost: the key is enough", async (t) => {
  const s = await withClaimable(t);
  fs.rmSync(path.join(s.env.HYDRADB_CONFIG_DIR!, "claimable.json"));
  assert.equal((await cli(s, ["claim"], server().fn)).code, 0);
  assert.equal(Object.values(records(s))[0]!.claim_url, `${LINK}-new`);
  write(path.join(s.env.HYDRADB_CONFIG_DIR!, "claimable.json"), "{broken");
  assert.equal((await cli(s, ["status"], server().fn)).code, 0);
});

test("doctor: explains an expired key, used-up usage and the daily limit without a billing link", async (t) => {
  const s = await withClaimable(t);
  const doctor = async (over: Record<string, Reply>) => {
    const ff = server();
    return (await cli(s, ["doctor"], async (u, i) => {
      const o = over[`${i?.method} ${new URL(u).pathname}`];
      return o ? new Response(JSON.stringify(o.body), { status: o.status }) : ff.fn(u, i);
    })).out;
  };
  assert.match(await doctor({ "GET /databases": refusal(401, "CLAIMABLE_DATABASE_EXPIRED") }), /✗ key: This database was deleted because nobody claimed it/);
  const used = await doctor({ "POST /context/ingest": refusal(402, "PLAN_LIMITED", { claimable: true }) });
  assert.match(used, /✓ owner: Nobody has claimed this database yet/);
  assert.match(used, /✗ store: This claimable database has used its included usage\. Searching still works/);
  const daily = await doctor({ "POST /context/ingest": refusal(402, "DAILY_LIMIT", { claimable: true, resets_at: "2026-12-17T00:00:00Z" }) });
  assert.match(daily, /used today's limit/);
  assert.match(await doctor({ "POST /context/ingest": refusal(403, "CLAIM_REQUIRED", { claimable: true }) }), /needs an owner/);
  assert.doesNotMatch(used + daily, /dashboard\.hydradb\.com\/billing/);
});

test("unlink leaves an unclaimed claimable database alone and says why", async (t) => {
  const s = await withClaimable(t);
  const ff = server();
  const r = await cli(s, ["unlink"], ff.fn);
  assert.equal(r.code, 1);
  assert.match(r.out, /claimable database support-bot/);
  assert.match(envFile(s), /TEMP0001/);
  assert.equal(ff.calls.length, 0);
});

test("a key file git tracks, or a folder that can't be written, stops it before a database is made", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const git = new RealRunner();
  await git.run("git", ["init", "-q"], { cwd: s.dir });
  write(path.join(s.dir, ".env.local"), "A=1\n");
  await git.run("git", ["add", "-f", ".env.local"], { cwd: s.dir });
  const ff = server();
  const r = await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], ff.fn, { runner: git });
  assert.equal(r.code, 1);
  assert.match(r.err, /tracked by git/);
  assert.equal(ff.creates(), 0);
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const ro = sandbox(); t.after(() => { fs.chmodSync(ro.dir, 0o700); ro.cleanup(); });
    write(path.join(ro.dir, ".gitignore"), ".env.local\n");
    fs.chmodSync(ro.dir, 0o500);
    const r2 = await cli(ro, ["init", "-y", "--claimable", "--email", "sam@acme.com"], ff.fn);
    assert.equal(r2.code, 1);
    assert.equal(ff.creates(), 0);
  }
});

test("made, but the key can't be saved: the person still gets the link", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const s = sandbox(); t.after(() => { fs.chmodSync(s.dir, 0o700); s.cleanup(); });
  const ff = server();
  const r = await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], async (u, i) => {
    const res = await ff.fn(u, i);
    fs.chmodSync(s.dir, 0o500);
    return res;
  });
  assert.equal(r.code, 1);
  assert.match(r.err, /key couldn't be saved[\s\S]*claim#link-one/);
});

test("an empty one: setup, status and a new link say it goes sooner, until something is added", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const soon = /It is empty\. If nothing is added to it, it is deleted sooner, on /;
  const made = await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], server().fn);
  assert.match(made.out, soon);
  const live = (more: object) => ({ status: 200, body: { status: "live", database: "support-bot", expires_at: inDays(30), ...more } });
  assert.match((await cli(s, ["status"], server({ current: live({ delete_if_empty_at: inDays(10) }) }).fn)).out, soon);
  assert.doesNotMatch((await cli(s, ["status"], server({ current: live({ documents: 2, memories: 0 }) }).fn)).out, /empty/);
  const link = await cli(s, ["claim"], server({ link: { status: 200, body: { database: "support-bot", claim_url: LINK, expires_at: inDays(30), delete_if_empty_at: inDays(10) } } }).fn);
  assert.match(link.out, soon);
});

test("a deleted one says whether it was empty", () => {
  const said = (detail: object) => explainError(401, { detail: { error_code: "CLAIMABLE_DATABASE_EXPIRED", ...detail } }).explain;
  assert.match(said({ deleted_empty: true }), /nothing was added to it and nobody claimed it/);
  assert.doesNotMatch(said({}), /nothing was added/);
});

test("a missing deadline, or one that has passed, doesn't break the words", () => {
  assert.match(describeClaimable({ state: "live", record: { database: "d" } }, true)[0]!, /deleted at its deadline/);
  assert.equal(describeClaimable({ state: "unknown", record: { database: "d", expires_at: inDays(-2), claim_url: LINK } }, true).length, 1, "no link to a deleted database");
  assert.deepEqual(describeClaimable({ state: "none" }, true), []);
});

const FOR_SAM = `Your HydraDB database is ready. Claim it to keep it, for free:\n${LINK}\n\nIf nobody claims it by January 15, 2027, it is deleted with everything in it.\nSign in as sam@acme.com to claim it. Nobody else can.\nWe also emailed you this link.`;
const emailed = { database: "support-bot", claim_url: LINK, expires_at: inDays(30), claim_email: "sam@acme.com", emailed: true, message: FOR_SAM };

test("--email: only that person can claim it, and the chat gets the words of the email", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const ff = server({ create: { status: 201, body: { ...emailed, api_key: TKEY, workspace_id: "tmp1" } } });
  const r = await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], ff.fn);
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(ff.bodies, [{ database: "support-bot", email: "sam@acme.com" }]);
  assert.ok(r.out.includes(FOR_SAM.replace("\n\n", "\n")), r.out);
  assert.match(r.out, /A message for the user, who may not see this output/);
  assert.doesNotMatch(r.out, /Anyone/);
  assert.equal((Object.values(records(s))[0] as { claim_email?: string }).claim_email, "sam@acme.com");
  // Later on, the server only says a masked address.
  const st = await cli(s, ["status"], server({ current: { status: 200, body: { status: "live", database: "support-bot", expires_at: inDays(29), claim_email: "s***@acme.com" } } }).fn);
  assert.match(st.out, /Only sam@acme\.com can claim it/);
  const json = JSON.parse((await cli(s, ["status", "--json"], server().fn)).out);
  assert.equal(json.claimable.claim_email, undefined, "the server says anyone can now");
  // The folder keeps its database, so another address needs a new link.
  const again = await cli(s, [...start, "--claimable", "--email", "eve@acme.com"], server().fn);
  assert.match(again.out, /--email changed nothing.*claim --email eve@acme\.com/);
});

test("claim --email: sends the address, and shows what the server wrote", async (t) => {
  const s = await withClaimable(t);
  const ff = server({ link: { status: 200, body: emailed } });
  const r = await cli(s, ["claim", "--email", "sam@acme.com", "--json"], ff.fn);
  const got = JSON.parse(r.out);
  assert.deepEqual([ff.linkBodies, got.claim_email, got.emailed], [[{ email: "sam@acme.com" }], "sam@acme.com", true]);
  assert.ok(got.message.includes("Sign in as sam@acme.com to claim it. Nobody else can."));
  const plain = server();
  await cli(s, ["claim"], plain.fn);
  assert.deepEqual(plain.linkBodies, [{}]);
  const bad = await cli(s, ["claim", "--email", "sam"], server({ link: refusal(400, "BAD_REQUEST") }).fn);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /the old one still works/);
});

test("--email with no address, or without --claimable, changes nothing", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  for (const argv of [[...start, "--claimable", "--email"], [...start, "--claimable", "--email="], [...start, "--email", "sam@acme.com"], ["claim", "--email"]]) {
    const ff = server();
    const r = await cli(s, argv, ff.fn);
    assert.equal(r.code, 1, argv.join(" "));
    assert.match(r.err, /--email/);
    assert.equal(ff.calls.length, 0);
  }
  assert.deepEqual(fs.readdirSync(s.dir), []);
});

const byHand = ["init", "--agent", "codex", "--database", "support-bot", "--claimable"];

test("a person at the terminal is asked for their email, and it makes the link theirs", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const ff = server({ create: { status: 201, body: { ...emailed, api_key: TKEY, workspace_id: "tmp1" } } });
  const r = await cli(s, byHand, ff.fn, { answers: ["sam@acme.com"] });
  assert.equal(r.code, 0, r.all);
  assert.match(r.err, /A claimable database is yours: HydraDB emails you the claim link, and only you can claim it/);
  assert.deepEqual(ff.bodies, [{ database: "support-bot", email: "sam@acme.com" }]);
  assert.doesNotMatch(r.all, /No email address was given/);
});

test("at a terminal, no email means no database: Enter, a closed terminal or three mistypes change nothing", async (t) => {
  for (const [why, answers] of [["Enter", [""]], ["closed", [undefined]], ["mistyped", ["sam", "sam@", "sam at acme"]]] as const) {
    const s = sandbox(); t.after(s.cleanup);
    const ff = server();
    const r = await cli(s, byHand, ff.fn, { answers: [...answers] });
    assert.equal(r.code, 1, `${why}: ${r.all}`);
    assert.equal(ff.creates(), 0, why);
    assert.deepEqual(fs.readdirSync(s.dir), [], why);
    assert.match(r.err, /No email address, so no database was made and nothing was changed\. Run the same command again with your address, or sign in with `npx -y @hydradb\/setup@latest login`/, why);
    assert.doesNotMatch(r.err, /skip/i, why);
  }
  // A mistype is not the end of it: the next answer counts.
  const s = sandbox(); t.after(s.cleanup);
  const ff = server();
  const r = await cli(s, byHand, ff.fn, { answers: ["sam", "sam@acme.com"] });
  assert.match(r.err, /doesn't look like an email address/);
  assert.deepEqual(ff.bodies, [{ database: "support-bot", email: "sam@acme.com" }]);
});

test("a person who picks the claimable start from the question is asked for their email next", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const ff = server();
  const r = await cli(s, ["init", "--agent", "codex", "--database", "support-bot"], ff.fn, { answers: ["1", "sam@acme.com"] });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(ff.bodies, [{ database: "support-bot", email: "sam@acme.com" }]);
});

test("with --email nobody is asked at the terminal, by hand or as an agent", async (t) => {
  for (const argv of [[...byHand, "--email", "eve@acme.com"], [...byHand, "-y", "--email", "eve@acme.com"], [...byHand, "--json", "--email", "eve@acme.com"]]) {
    const s = sandbox(); t.after(s.cleanup);
    const ff = server();
    // An answer is waiting. Nobody may read it.
    const r = await cli(s, argv, ff.fn, { answers: ["sam@acme.com"] });
    assert.equal(r.code, 0, r.all);
    assert.doesNotMatch(r.err, /A claimable database is yours/, argv.join(" "));
    assert.equal(ff.bodies[0]!.email, "eve@acme.com", argv.join(" "));
  }
});

test("an agent that gave no email is stopped before anything is made, and gets the command to run", async (t) => {
  for (const flag of ["-y", "--json"]) {
    const s = sandbox(); t.after(s.cleanup);
    const ff = server();
    // An answer is waiting. An agent's run may not read it.
    const r = await cli(s, [...byHand, flag], ff.fn, { answers: ["sam@acme.com"] });
    assert.equal(r.code, 2, r.all);
    assert.equal(ff.creates(), 0, flag);
    assert.deepEqual(fs.readdirSync(s.dir), [], flag);
    const said = flag === "--json" ? JSON.parse(r.out) : undefined;
    const text = said ? `${said.question} ${said.next}` : r.err;
    assert.match(text, /is made for one person, so it needs their email address in --email/);
    assert.match(text, /Ask the user for their email address/);
    assert.match(text, /A guessed or made-up address locks them out/);
    assert.match(text, /If nobody is there to ask, stop here/);
    assert.match(text, /Nothing was changed\./);
    // There is no way to make one without an address, so none is offered.
    assert.doesNotMatch(r.all, /--no-email|without_email|anyone who has the claim link/);
    const command = `npx -y @hydradb/setup@latest ${[...byHand, flag].join(" ")} --email <their email address>`;
    if (said) {
      assert.equal(said.needs, "email");
      assert.equal(said.command, command);
    } else {
      assert.ok(r.err.includes(`$ ${command}`), r.err);
    }

    // The command with their address then makes it, for that person.
    const forSam = await cli(s, [...byHand, flag, "--email", "sam@acme.com"], ff.fn);
    assert.equal(forSam.code, 0, forSam.all);
    assert.equal(ff.bodies.at(-1)!.email, "sam@acme.com");
  }
});

test("the command an agent gets still works when its own ended in --", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const ff = server();
  // After a bare -- nothing is a flag, so the answer goes before it.
  const asked = JSON.parse((await cli(s, [...byHand, "--json", "--"], ff.fn)).out);
  assert.equal(asked.command, "npx -y @hydradb/setup@latest init --agent codex --database support-bot --claimable --json --email <their email address> --");
  const made = await cli(s, [...byHand, "--json", "--email", "sam@acme.com", "--"], ff.fn);
  assert.equal(made.code, 0, made.all);
  assert.equal(ff.creates(), 1);

  // The choice before it has the same flags to place.
  const other = sandbox(); t.after(other.cleanup);
  const choice = JSON.parse((await cli(other, [...start, "--json", "--"], server().fn)).out);
  assert.deepEqual(choice.options[0].commands, ["npx -y @hydradb/setup@latest init -y --agent codex --database support-bot --json --claimable --email <their email address> --"]);
});

test("--no-email is not a way around it: no database is made without an address", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const ff = server();
  const r = await cli(s, [...byHand, "-y", "--no-email"], ff.fn);
  assert.equal(r.code, 2, r.all);
  assert.equal(ff.creates(), 0);
});

test("a folder that already has its database is set up again without an email", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const ff = server();
  assert.equal((await cli(s, [...byHand, "-y", "--email", "sam@acme.com"], ff.fn)).code, 0);
  // Nothing new is made, so there is nobody to ask about.
  const again = await cli(s, [...byHand, "-y"], ff.fn);
  assert.equal(again.code, 0, again.all);
  assert.equal(ff.creates(), 1);
});

test("a database with no email on record says how the link becomes one person's", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  // The answer names no claim_email, as for a database made before one was needed.
  const r = await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], server().fn);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /No email address was given, so anyone who has this link can claim the database\. With the user's own address, `npx -y @hydradb\/setup@latest claim --email <address>` makes a link that only they can use/);
  const json = JSON.parse((await cli(sandboxed(t), [...start, "--claimable", "--email", "sam@acme.com", "--json"], server().fn)).out);
  assert.match(json.claimable.tell_user.at(-1), /claim --email <address>/);
  // With an address on record there is nothing to add.
  const forSam = await cli(sandboxed(t), [...start, "--claimable", "--email", "sam@acme.com"], server({ create: { status: 201, body: { ...emailed, api_key: TKEY, workspace_id: "tmp1" } } }).fn);
  assert.doesNotMatch(forSam.out, /No email address was given/);
});

function sandboxed(t: { after: (f: () => void) => void }): S {
  const s = sandbox();
  t.after(s.cleanup);
  return s;
}

test("every request says it comes from the setup tool, at this version", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const ff = server();
  assert.equal((await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], ff.fn)).code, 0);
  assert.equal(CLIENT, `hydradb-setup/${VERSION}`);
  assert.equal(VERSION, JSON.parse(read(path.join(__dirname, "..", "..", "package.json"))).version);
  assert.ok(ff.calls.length > 0);
  for (const c of ff.calls) {
    assert.equal(c.headers["User-Agent"], CLIENT, `${c.method} ${c.url}`);
    assert.equal(c.headers["X-HydraDB-Client"], CLIENT, `${c.method} ${c.url}`);
  }
});
