import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** A temp home and a project folder inside it, cleaned up by the caller's `t.after`. */
export function sandbox(): { root: string; home: string; dir: string; env: Record<string, string>; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hydradb-setup-test-"));
  const home = path.join(root, "home");
  const dir = path.join(home, "app");
  fs.mkdirSync(dir, { recursive: true });
  // Existing tests keep today's control path and make no PostHog call.
  const env = { HYDRADB_HOME_OVERRIDE: home, HYDRADB_CONFIG_DIR: path.join(home, ".hydradb"), PATH: "", HYDRADB_TELEMETRY: "0" };
  return { root, home, dir, env, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

export const KEY = "hdb_live_TESTKEY000.secretsecretsecretsecret9999";

export function read(p: string): string {
  return fs.readFileSync(p, "utf8");
}

export function write(p: string, text: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}

/** A fetch stub: routes keyed by "METHOD /path". */
export function fakeFetch(routes: Record<string, (url: URL, init?: RequestInit) => { status: number; body: unknown }>) {
  const calls: { method: string; url: URL; headers: Record<string, string> }[] = [];
  const fn = async (u: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(u);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, url, headers: (init?.headers ?? {}) as Record<string, string> });
    const h = routes[`${method} ${url.pathname}`];
    if (!h) return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    const r = h(url, init);
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "Content-Type": "application/json" } });
  };
  return { fn, calls };
}
