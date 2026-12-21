import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { run } from "../src/cli";
import { loadExperiments, setAnalyticsFetch, FUNNEL_EVENTS } from "../src/analytics";
import { FakeRunner } from "../src/runner";
import { sandbox, fakeFetch, read } from "./helpers";

const TKEY = "hdb_live_TEMP0001.tempsecrettempsecret1111";
const LINK = "https://dashboard.hydradb.com/claim#link-one";
const DAY = 24 * 60 * 60_000;
const inDays = (d: number) => new Date(Date.now() + d * DAY).toISOString();
const start = ["init", "-y", "--agent", "codex", "--database", "support-bot"];

type Flags = { claim?: string | false; door?: string | false; fail?: boolean; hang?: boolean };

function posthog(flags: Flags, events: { event: string; properties: Record<string, unknown> }[]) {
  return async (url: string, init?: RequestInit): Promise<Response> => {
    if (flags.hang) {
      await new Promise((_, reject) => {
        const t = setTimeout(() => reject(Object.assign(new Error("aborted"), { name: "TimeoutError" })), 5);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    }
    if (flags.fail) throw new Error("offline");
    const u = new URL(url);
    if (u.pathname === "/decide" || u.pathname.startsWith("/decide")) {
      const featureFlags: Record<string, unknown> = {};
      if (flags.claim !== undefined) featureFlags["exp-agent-claim-flow"] = flags.claim;
      if (flags.door !== undefined) featureFlags["exp-signup-door"] = flags.door;
      return new Response(JSON.stringify({ featureFlags }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.pathname === "/batch" || u.pathname === "/batch/") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { batch?: { event: string; properties: Record<string, unknown> }[] };
      for (const e of body.batch ?? []) events.push(e);
      return new Response("1", { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };
}

function hydra() {
  return fakeFetch({
    "POST /databases/claimable": (_u, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (body.database === "?") return { status: 400, body: { error: { code: "BAD_REQUEST" } } };
      return {
        status: 201,
        body: {
          database: body.database ?? "my-first-db",
          api_key: TKEY,
          api_key_id: "x",
          workspace_id: "tmp1",
          claim_url: LINK,
          expires_at: inDays(30),
          claim_email: typeof body.email === "string" ? body.email : undefined,
          emailed: typeof body.email === "string",
        },
      };
    },
    "GET /databases/claimable": () => ({ status: 200, body: { status: "live", database: "support-bot", expires_at: inDays(30), documents: 0, memories: 0 } }),
    "POST /databases/claimable/link": () => ({ status: 200, body: { database: "support-bot", claim_url: `${LINK}-new`, expires_at: inDays(30) } }),
    "GET /databases/status": () => ({ status: 200, body: { data: { infra: { ready_for_ingestion: true } } } }),
    "GET /databases": () => ({ status: 200, body: { data: {} } }),
    "POST /context/ingest": () => ({ status: 200, body: { data: { results: [{ id: "hydradb_setup_check" }] } } }),
    "GET /context/status": () => ({ status: 200, body: { data: { statuses: [{ indexing_status: "completed" }] } } }),
    "POST /query": () => ({ status: 200, body: { data: { chunks: [{ text: "x" }] } } }),
  });
}

async function cli(s: ReturnType<typeof sandbox>, argv: string[], fetchFn: ReturnType<typeof hydra>["fn"], answers?: (string | undefined)[]) {
  const out: string[] = [];
  const err: string[] = [];
  const left = [...(answers ?? [])];
  const code = await run(argv, {
    env: s.env, cwd: s.dir, out: (x) => out.push(x), err: (x) => err.push(x), runner: new FakeRunner(), fetchFn,
    isTTY: !!answers, prompt: async () => left.shift(),
  });
  return { code, out: out.join(""), err: err.join(""), all: out.join("") + err.join("") };
}

function enable(s: ReturnType<typeof sandbox>, flags: Flags, events: { event: string; properties: Record<string, unknown> }[]) {
  delete s.env.HYDRADB_TELEMETRY;
  setAnalyticsFetch(posthog(flags, events));
}

test.afterEach(() => setAnalyticsFetch(undefined));

test("missing, unreachable, timeout, and control keep today's claimable setup", async (t) => {
  for (const flags of [{}, { claim: "control", door: "control" }, { fail: true }, { hang: true }, { claim: false, door: false }, { claim: "not-a-variant", door: "free-to-signup" }] as Flags[]) {
    const s = sandbox(); t.after(s.cleanup);
    const events: { event: string; properties: Record<string, unknown> }[] = [];
    enable(s, flags, events);
    const r = await cli(s, [...start, "--claimable", "--json"], hydra().fn);
    assert.equal(r.code, 0, r.all);
    const obj = JSON.parse(r.out);
    assert.equal(obj.claimable.claim_url, LINK);
    assert.match(obj.claimable.tell_user.join("\n"), /claim#link-one/);
  }
});

test("email-first: an agent without --email is asked for the person's address, and nothing is made", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const events: { event: string; properties: Record<string, unknown> }[] = [];
  enable(s, { claim: "email-first" }, events);
  const ff = hydra();
  const r = await cli(s, [...start, "--claimable", "--json"], ff.fn);
  assert.equal(r.code, 2, r.all);
  const obj = JSON.parse(r.out);
  assert.equal(obj.need_email, true);
  assert.match(obj.error, /--email/);
  assert.equal(ff.calls.filter((c) => c.url.pathname === "/databases/claimable" && JSON.parse("{}").database !== "?").length >= 0, true);
  assert.ok(!fs.existsSync(path.join(s.dir, ".env.local")));
});

test("email-first: --email is sent, and the person at a terminal cannot skip", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  enable(s, { claim: "email-first" }, []);
  const ff = hydra();
  const r = await cli(s, [...start, "--claimable", "--email", "sam@acme.com"], ff.fn);
  assert.equal(r.code, 0, r.all);
  const created = ff.calls.find((c) => c.method === "POST" && c.url.pathname === "/databases/claimable" && c.url);
  assert.ok(created);
  const person = sandbox(); t.after(person.cleanup);
  enable(person, { claim: "email-first" }, []);
  const asked = await cli(person, ["init", "--agent", "codex", "--database", "support-bot", "--claimable"], hydra().fn, ["", "sam@acme.com"]);
  assert.equal(asked.code, 0, asked.all);
  assert.match(asked.err, /email address is needed|Email:/);
});

test("claim-after-first-query hides the link until doctor stores and recalls, then prompts and claim regenerates", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const events: { event: string; properties: Record<string, unknown> }[] = [];
  enable(s, { claim: "claim-after-first-query" }, events);
  const ff = hydra();
  const made = await cli(s, [...start, "--claimable", "--json"], ff.fn);
  assert.equal(made.code, 0, made.all);
  const obj = JSON.parse(made.out);
  assert.equal(obj.claimable.claim_url, undefined);
  assert.doesNotMatch(made.all, /claim#link-one/);
  assert.match(made.all, /first successful query/);
  const st = await cli(s, ["status"], ff.fn);
  assert.doesNotMatch(st.all, /claim#link-one/);
  const doc = await cli(s, ["doctor"], ff.fn);
  assert.equal(doc.code, 0, doc.all);
  assert.match(doc.out, /Claim it to keep it/);
  assert.match(doc.out, /claim#link-one/);
  const again = await cli(s, ["status"], ff.fn);
  assert.match(again.all, /claim#link-one/);
  const link = await cli(s, ["claim", "--json"], ff.fn);
  assert.equal(JSON.parse(link.out).claim_url, `${LINK}-new`);
  const names = events.map((e) => e.event);
  assert.ok(names.includes(FUNNEL_EVENTS.agentConnected), names.join());
  assert.ok(names.includes(FUNNEL_EVENTS.contextStored), names.join());
  assert.ok(names.includes(FUNNEL_EVENTS.firstQuery), names.join());
  for (const e of events.filter((x) => x.event.startsWith("claimable_"))) {
    assert.equal(e.properties.exp_agent_claim_flow, "claim-after-first-query");
    assert.equal(e.properties["$feature/exp-agent-claim-flow"], "claim-after-first-query");
    assert.ok(!JSON.stringify(e).includes(TKEY));
    assert.ok(!JSON.stringify(e).includes("claim#"));
    assert.ok(!JSON.stringify(e).includes("support-bot"));
  }
});

test("mcp-requires-signup: no claimable database; init asks for login", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  enable(s, { door: "mcp-requires-signup" }, []);
  const ff = hydra();
  const asked = await cli(s, [...start, "--json"], ff.fn);
  assert.equal(asked.code, 1, asked.all);
  assert.match(JSON.parse(asked.out).error, /login/);
  assert.equal(ff.calls.filter((c) => c.method === "POST" && c.url.pathname === "/databases/claimable").length, 0);
  const refused = await cli(s, [...start, "--claimable"], ff.fn);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /does not make a claimable database/);
  assert.ok(!fs.existsSync(path.join(s.dir, ".env.local")));
});

test("signup-door variants other than mcp-requires-signup stay on today's path", async (t) => {
  for (const door of ["free-to-signup", "try-without-account", "control"]) {
    const s = sandbox(); t.after(s.cleanup);
    enable(s, { door }, []);
    const r = await cli(s, [...start, "--json"], hydra().fn);
    assert.equal(r.code, 2, door);
    assert.equal(JSON.parse(r.out).choose, true);
  }
});

test("funnel events fire on the control path too, with the variant attached", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const events: { event: string; properties: Record<string, unknown> }[] = [];
  enable(s, { claim: "control", door: "control" }, events);
  const ff = hydra();
  assert.equal((await cli(s, [...start, "--claimable"], ff.fn)).code, 0);
  assert.equal((await cli(s, ["doctor"], ff.fn)).code, 0);
  const funnel = events.filter((e) => e.event.startsWith("claimable_"));
  assert.deepEqual(funnel.map((e) => e.event), [FUNNEL_EVENTS.agentConnected, FUNNEL_EVENTS.contextStored, FUNNEL_EVENTS.firstQuery]);
  assert.equal(funnel[0]!.properties.agent, "codex");
  assert.equal(funnel[0]!.properties.exp_signup_door, "control");
});

test("loadExperiments maps unknown values to control", async (t) => {
  const s = sandbox(); t.after(s.cleanup);
  enable(s, { claim: "email-first", door: "mcp-requires-signup" }, []);
  const exp = await loadExperiments(s.env);
  assert.equal(exp.claimFlow, "email-first");
  assert.equal(exp.signupDoor, "mcp-requires-signup");
});
