import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs, run } from "../src/cli";
import { parseRef, resolveRef, withRef, withRefInText } from "../src/ref";
import { FakeRunner } from "../src/runner";
import { sandbox } from "./helpers";

const CLAIM = "https://dashboard.hydradb.com/claim#link-one";
const SIGNUP = "https://dashboard.hydradb.com/sign-up";

test("parseRef keeps a short URL-safe id and ignores anything else", () => {
  assert.equal(parseRef("partner_1"), "partner_1");
  assert.equal(parseRef("  abc.DEF:9  "), "abc.DEF:9");
  assert.equal(parseRef("abc.DEF~9"), undefined);
  assert.equal(parseRef("a".repeat(100)), "a".repeat(100));
  assert.equal(parseRef("a".repeat(101)), undefined);
  assert.equal(parseRef(""), undefined);
  assert.equal(parseRef("has space"), undefined);
  assert.equal(parseRef("bad/id"), undefined);
  assert.equal(parseRef("id?x=1"), undefined);
  assert.equal(parseRef(true), undefined);
  assert.equal(parseRef(undefined), undefined);
});

test("resolveRef prefers a usable --ref, then HYDRADB_REF, and ignores a bad one", () => {
  assert.equal(resolveRef("from-flag", "from-env"), "from-flag");
  assert.equal(resolveRef(undefined, "from-env"), "from-env");
  assert.equal(resolveRef("nope!", "from-env"), "from-env");
  assert.equal(resolveRef("nope!", "also bad"), undefined);
  assert.equal(resolveRef(true, undefined), undefined);
});

test("parseArgs reads --ref and --ref=", () => {
  assert.equal(parseArgs(["init", "--ref", "abc"]).flags.ref, "abc");
  assert.equal(parseArgs(["init", "--ref=abc"]).flags.ref, "abc");
});

test("withRef puts ref in the query string, before a claim link's fragment", () => {
  assert.equal(withRef(CLAIM, "partner_1"), "https://dashboard.hydradb.com/claim?ref=partner_1#link-one");
  assert.equal(withRef(SIGNUP, "partner_1"), "https://dashboard.hydradb.com/sign-up?ref=partner_1");
  assert.equal(withRef("https://dashboard.hydradb.com/sign-up?source=setup", "visitor:abc"), "https://dashboard.hydradb.com/sign-up?source=setup&ref=visitor%3Aabc");
  assert.equal(withRef("https://dashboard.hydradb.com/claim?ref=partner_1#link-one", "partner_1"), "https://dashboard.hydradb.com/claim?ref=partner_1#link-one");
  assert.equal(withRef(withRef(CLAIM, "partner_1"), "partner_1"), "https://dashboard.hydradb.com/claim?ref=partner_1#link-one");
  assert.equal(withRef(CLAIM, undefined), CLAIM);
  assert.equal(withRef("https://dashboard.hydradb.com/oauth/authorize?client_id=hydradb-cli", "partner_1"), "https://dashboard.hydradb.com/oauth/authorize?client_id=hydradb-cli");
});

test("withRefInText rewrites sign-up and claim links and leaves the rest", () => {
  const text = `Sign up (${SIGNUP}) or open ${CLAIM}. Then https://dashboard.hydradb.com/oauth/authorize.`;
  assert.equal(
    withRefInText(text, "partner_1"),
    "Sign up (https://dashboard.hydradb.com/sign-up?ref=partner_1) or open https://dashboard.hydradb.com/claim?ref=partner_1#link-one. Then https://dashboard.hydradb.com/oauth/authorize.",
  );
  assert.equal(withRefInText(text, undefined), text);
  const json = JSON.stringify({ message: "Sign up: https://dashboard.hydradb.com/sign-up?source=mcp_setup\nNo email" });
  assert.match(withRefInText(json, "partner_1"), /sign-up\?source=mcp_setup&ref=partner_1\\nNo email/);
});

function claimServer() {
  const bodies: Record<string, unknown>[] = [];
  const fetchFn = async (u: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(u);
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "POST" && url.pathname === "/databases/claimable") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (body.database === "?") return new Response(JSON.stringify({ error: { code: "BAD_REQUEST" } }), { status: 400 });
      bodies.push(body);
      return new Response(JSON.stringify({
        database: "support-bot",
        api_key: "hdb_live_TEMP0001.tempsecrettempsecret1111",
        api_key_id: "x",
        workspace_id: "tmp1",
        claim_url: CLAIM,
        expires_at: new Date(Date.now() + 86400000).toISOString(),
        message: `Claim it:\n${CLAIM}`,
      }), { status: 201 });
    }
    if (method === "GET" && url.pathname === "/databases/status") {
      return new Response(JSON.stringify({ data: { infra: { ready_for_ingestion: true } } }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
  };
  return { fetchFn, bodies };
}

async function initClaimable(env: Record<string, string>, argv: string[]) {
  const s = sandbox();
  const server = claimServer();
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, {
    env: { ...s.env, ...env },
    cwd: s.dir,
    out: (x) => out.push(x),
    err: (x) => err.push(x),
    runner: new FakeRunner(),
    fetchFn: server.fetchFn,
    isTTY: false,
  });
  const result = { code, out: out.join(""), err: err.join(""), bodies: server.bodies, cleanup: s.cleanup };
  return result;
}

test("init --ref sends ref and prints the claim link with ref before the fragment", async (t) => {
  const r = await initClaimable({}, ["init", "-y", "--json", "--agent", "generic", "--database", "support-bot", "--claimable", "--email", "sam@acme.com", "--ref", "partner_1"]);
  t.after(r.cleanup);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.bodies, [{ database: "support-bot", email: "sam@acme.com", ref: "partner_1" }]);
  const obj = JSON.parse(r.out);
  assert.equal(obj.claimable.claim_url, "https://dashboard.hydradb.com/claim?ref=partner_1#link-one");
  assert.match(obj.claimable.tell_user.join("\n"), /claim\?ref=partner_1#link-one/);
});

test("HYDRADB_REF does the same, and an invalid --ref is ignored", async (t) => {
  const fromEnv = await initClaimable({ HYDRADB_REF: "from_env" }, ["init", "-y", "--json", "--agent", "generic", "--database", "support-bot", "--claimable", "--email", "sam@acme.com"]);
  t.after(fromEnv.cleanup);
  assert.equal(fromEnv.code, 0, fromEnv.err);
  assert.equal(fromEnv.bodies[0]?.ref, "from_env");
  assert.equal(JSON.parse(fromEnv.out).claimable.claim_url, "https://dashboard.hydradb.com/claim?ref=from_env#link-one");

  const bad = await initClaimable({}, ["init", "-y", "--json", "--agent", "generic", "--database", "support-bot", "--claimable", "--email", "sam@acme.com", "--ref", "not valid"]);
  t.after(bad.cleanup);
  assert.equal(bad.code, 0, bad.err);
  assert.deepEqual(bad.bodies, [{ database: "support-bot", email: "sam@acme.com" }]);
  assert.equal(JSON.parse(bad.out).claimable.claim_url, CLAIM);
});

test("a sign-up link printed after a refused create carries ref", async (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const fetchFn = async (u: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(u);
    if ((init?.method ?? "GET") === "POST" && url.pathname === "/databases/claimable") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (body.database === "?") return new Response(JSON.stringify({ error: { code: "BAD_REQUEST" } }), { status: 400 });
      return new Response(JSON.stringify({
        success: false,
        error: { code: "CLAIMABLE_DATABASES_FULL", message: "full" },
        detail: { error_code: "CLAIMABLE_DATABASES_FULL", limit: "device", sign_up_url: SIGNUP, resets_at: "2026-12-18T00:00:00Z" },
      }), { status: 429 });
    }
    return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
  };
  const err: string[] = [];
  const code = await run(["init", "-y", "--agent", "generic", "--database", "support-bot", "--claimable", "--email", "sam@acme.com", "--ref", "partner_1"], {
    env: s.env, cwd: s.dir, out: () => {}, err: (x) => err.push(x), runner: new FakeRunner(), fetchFn, isTTY: false,
  });
  assert.equal(code, 1);
  assert.match(err.join(""), /https:\/\/dashboard\.hydradb\.com\/sign-up\?ref=partner_1/);
});

test("--ref with no id is an error and makes no request", async (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const out: string[] = [];
  const code = await run(["init", "-y", "--json", "--claimable", "--email", "sam@acme.com", "--ref"], {
    env: s.env, cwd: s.dir, out: (x) => out.push(x), err: () => {}, runner: new FakeRunner(),
    fetchFn: async () => { throw new Error("no request expected"); }, isTTY: false,
  });
  assert.equal(code, 1);
  assert.match(JSON.parse(out.join("")).error, /--ref needs an id/);
});

test("without --ref the create body and claim link stay as they are", async (t) => {
  const r = await initClaimable({}, ["init", "-y", "--json", "--agent", "generic", "--database", "support-bot", "--claimable", "--email", "sam@acme.com"]);
  t.after(r.cleanup);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.bodies, [{ database: "support-bot", email: "sam@acme.com" }]);
  assert.equal(JSON.parse(r.out).claimable.claim_url, CLAIM);
});
