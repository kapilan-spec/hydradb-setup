# @hydradb/setup (setup tool, command `hydradb-setup`)

`npx -y @hydradb/setup@latest <command>` sets up HydraDB in a project and in the user's coding agent. It is what the dashboard's "paste this into your agent" prompt runs. Node 18+, no runtime dependencies.

An agent told only "set up HydraDB" can follow the [setup guide](https://docs.hydradb.com/get-started/prompt.md) with no ids and no account. `init --claimable` makes a database at once, which a person claims later to keep it. Or `login` opens the sign-in page, which signs the user up if needed, picks their workspace and creates the database `my-first-db`; `init` then reads both from the login.

## Commands

| Command | What it does |
|---|---|
| `login` | Signs this computer in once. Browser sign-in (OAuth 2.1 code + PKCE S256, client `hydradb-cli`, redirect to `http://127.0.0.1:<port>/callback`). The dashboard returns the login key once; it is saved to `~/.hydradb/config.json` (folder 0700, file 0600) and is only used to make a key per folder. Where no browser can open here (SSH, or Linux without a display) or with `--no-browser`, it prints a link and a code to approve on any device (device authorization, RFC 8628). Without a terminal, that first run ends at once with exit code 2 and the request is kept in `~/.hydradb/pending-login.json` (0600); running `login` again waits for the approval (100 s at a time). The user only ever gets one of the two. Without a terminal, the browser window is opened and waited for (10 minutes) by a process of its own, with its state in `~/.hydradb/browser-login.json` (0600, no secrets), so an agent that kills `login` early doesn't lose the approval: that run exits with code 2 or is killed, and running `login` again finishes from the same window. `--workspace`/`--database` preselect on the consent page. Times out after 5 minutes (`--timeout <s>`). Behind a proxy (`HTTPS_PROXY`, as in most cloud agents) every command restarts itself with `NODE_USE_ENV_PROXY=1`, which needs Node.js 22.21 or later. |
| `init` | Links the folder (`.hydradb`: workspace, database, optional collection; no secret), creates a key of its own for this folder (`POST /cli/keys` with the login key, labelled "<folder> on <computer>"), writes it as `HYDRADB_API_KEY` with `HYDRADB_DATABASE` to `.env.local` (`.env` for Python) without printing it, and records the key's id and label (never the secret) in `~/.hydradb/config.json`. A folder that already has a key keeps it. If the server can't make folder keys yet (404) or can't be reached, the folder gets the login key with a warning, and the next `init` replaces it. Then it git-ignores the key files, installs `@hydradb/sdk` or `hydradb-sdk` with the project's package manager, and sets up the agent named by `--agent`. Re-running changes nothing. Refuses `$HOME` and `/` unless `--force`. |
| `claim` | Makes a new claim link for this folder's claimable database (`POST /databases/claimable/link`, with the folder's own key). The link before it stops working. |
| `doctor` | Finds the key (env → `.env.local` → `.env` → `.hydradb` → CLI login), checks it, checks the database is ready, stores a memory in the collection `hydradb-setup-check` and recalls it. 401, 402 (`PLAN_LIMITED`, `DAILY_READ_LIMIT`, `DAILY_LIMIT`), 404 and 429 come back in plain words. Exit 1 on any failure. |
| `status` | Signed-in user, linked database, masked key and where it came from, a claimable database's deadline and claim link, which agents have HydraDB tooling, and the folder keys this computer made. |
| `mcp` | The local MCP launcher, used only by agents that can't use the hosted server with browser sign-in: resolves the key like `doctor` and starts `npx -y @hydradb/mcp@^1.1.0` with it in the environment. stdio, exit code and signals pass through. |
| `unlink` | Revokes only this folder's own key (with the CLI sign-in) and removes `HYDRADB_API_KEY` from `.env.local` / `.env`. The computer stays signed in and other folders keep working. If the folder holds the sign-in key itself, it is removed from the folder but not revoked. A key this sign-in didn't make is left alone, with a pointer to the dashboard. Run `init` to give the folder a new key. |
| `logout` | Deletes `~/.hydradb/config.json` and lists the folder keys this computer made: they keep working until revoked in the dashboard under API keys (labelled "<folder> on <computer>"). `logout --revoke` first revokes each of them and the login key (`DELETE /cli/keys/{id}`), reporting each result. |

Global: `--json` (machine output on stdout; progress on stderr), `-y/--yes`, `--help`, `--version`, `--dashboard-url`, `--base-url` (or `HYDRADB_DASHBOARD_URL`, `HYDRADB_BASE_URL`). `HYDRADB_CONFIG_DIR` moves `~/.hydradb`.

`init` flags: `--agent <id>`, `--claimable`, `--email <address>` (with `--claimable`), `--account`, `--workspace`, `--database`, `--collection`, `--goal agent|knowledge|coding|explore` (`coding` skips the SDK), `--key-from-env` (cloud agents, or any shell where `HYDRADB_API_KEY` is already set: use that key, write no key anywhere), `--no-sdk`, `--plugin` (the agent has a HydraDB plugin: also write the key file it reads), `--dir`, `--force`.

## Without a login

`init` asks one question: a claimable database, or a HydraDB account. With `-y`, `--json` or no terminal it prints the question, the command for each answer and the one to run when nobody can answer, and exits with code 2. Where the server offers no claimable databases it goes to the sign-in: an interactive `init` runs `login`, and otherwise it says to run `npx -y @hydradb/setup@latest login`, because an agent must show the user the sign-in link itself. A folder that already has a working key keeps it, with no login needed.

A **claimable database** is made without an account (`POST /databases/claimable`) and deleted at its deadline unless a person claims it. The server decides how long it lasts and what it includes.

- The key goes in the env file like any other. The claim link is as good as ownership, so it stays out of the project: `~/.hydradb/claimable.json` (0600) keeps it under the key's id.
- The request to make one is never repeated by itself, because a lost answer may mean that one was made.
- `--email <address>` on `init --claimable` or `claim` makes the link for one person: the server emails it to them, and only that address can claim the database. Without it, anyone with the link can. It is the person's own address: at a terminal `init --claimable` asks for it (Enter skips), and an agent that runs it with `-y` asks the person first. One that didn't is told how `claim --email` makes the link theirs afterwards. The server writes the message for the person, and setup prints it as it is, so the chat and the email say the same.
- Running `init` again keeps the database, shows the days left, and says when somebody claimed it. After the deadline it asks again, with the account first.
- `--claimable --force` replaces the folder's key with a new claimable database's. `--account` moves the folder to the account, and prints the old database's claim link once more.
- The hosted MCP server signs in to an account, so agents get the local launcher in such a folder: in `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `.agents/mcp_config.json`, and for Codex in the project's `.codex/config.toml` as `hydradb-claimable` (Codex merges it with `~/.codex/config.toml` and refuses a server that has both a URL and a command). Windsurf has no settings per folder, so it gets only the rule until the database is claimed.

## What each `--agent` writes

Agents that support a remote MCP server with their own browser sign-in get only the hosted URL `https://mcp.hydradb.com`: no key, no env, no local process. The agent asks the user to approve HydraDB in the browser the first time. Agents that can't (Copilot CLI, and cloud sessions with `--key-from-env`) get the local launcher `{"command": "npx", "args": ["-y", "@hydradb/setup@0", "mcp"]}`, which reads the key at start-up. No agent config file ever holds a key. JSON files keep their other entries, indentation and line endings; a file that isn't valid JSON is reported and left alone. Notes in shared files sit between `<!-- hydradb:start -->` and `<!-- hydradb:end -->` and are replaced in place on re-run.

| `--agent` | Writes / runs |
|---|---|
| `claude-code` | `claude plugin marketplace add hydra-db/hydradb-claude-code` + `claude plugin install hydradb@hydradb --scope user --yes` if `claude` is on PATH, else `~/.claude/settings.json` (`extraKnownMarketplaces.hydradb`, `enabledPlugins["hydradb@hydradb"]`); `.mcp.json` (`{"type": "http", "url": "https://mcp.hydradb.com"}`; approve with `/mcp` → Authenticate or `claude mcp login hydradb`); `CLAUDE.md` section; git-ignored `.hydradb-plugin.local.json` `{apiKey, tenantId}` for the plugin's hooks. With `--key-from-env`: `.mcp.json` with the launcher (no browser in a cloud session) and `CLAUDE.md`. |
| `codex` | `codex mcp add hydradb --url https://mcp.hydradb.com` if `codex` is on PATH (or the command fails → fallback), else appends `[mcp_servers.hydradb]` `url = "https://mcp.hydradb.com"` to `~/.codex/config.toml` without touching the rest; tells the user to run `codex mcp login hydradb`; `~/.agents/skills/hydradb/SKILL.md`; `AGENTS.md` section. With `--key-from-env`: only `AGENTS.md`. |
| `cursor` | `.cursor/mcp.json` (`mcpServers.hydradb.url`), `.cursor/rules/hydradb.mdc`. With `--key-from-env`: only the rule. |
| `vscode` | `.vscode/mcp.json` (`servers`, `type: "http"`, `url`; this file is VS Code's "Local harness", deprecated with removal planned for Feb 2027), `.github/instructions/hydradb.instructions.md`. |
| `copilot-cli` | `~/.copilot/mcp-config.json` (`mcpServers`, `type: "local"`, the launcher, `tools: ["*"]`: its docs show only header auth for remote servers), `.github/instructions/hydradb.instructions.md`. |
| `copilot-agent` | `.github/instructions/hydradb.instructions.md`; prints the repository secrets and MCP JSON to paste in GitHub settings. |
| `windsurf` | `~/.config/devin/mcp_config.json` (`url`, `transport: "http"`; Authenticate in the app or `devin mcp login hydradb`); `.devin/rules/hydradb.md`. |
| `gemini` | `.agents/mcp_config.json` (Antigravity, `serverUrl`), `.agents/skills/hydradb/SKILL.md`, `GEMINI.md` section; `.gemini/settings.json` (`httpUrl`) only if `gemini` is on PATH. |
| `openclaw` | `openclaw plugins install npm:@hydradb/openclaw --force` if `openclaw` is on PATH, else says to run it on the gateway machine. |
| `generic` | `AGENTS.md` section, `.agents/skills/hydradb/SKILL.md`; prints the hosted MCP config, and the launcher config as the fallback. |

Config shapes were checked against each agent's docs on 15 Dec 2026; the links are at the top of `src/agents/index.ts`.

After setup, `init` makes one authenticated read (`GET /databases/status`) with the header `X-HydraDB-Setup-Agent: <id>` so the dashboard can see the agent connect. A network failure there is a warning.

## Agents with a HydraDB plugin

HydraDB's coding-agent plugins (Codex, Cursor, OpenCode, Grok, Muse Code, DeepSeek) read their key from `.hydradb-plugin.local.json`, not from `.env.local`. With `--plugin`, `init` also writes `{apiKey, tenantId}` to that file for any `--agent`, with mode 0600, and adds it to `.gitignore`. Other settings already in the file are kept. Use `--agent generic` for an agent that has no id here. For Claude Code the file is written without the flag.

Once it has a key, the plugin saves the project's conversations and Markdown files to HydraDB, and searches HydraDB with each prompt. `"captureMode": "off"`, `"autoIngest": false` and `"autoRecall": false` in the same file turn all three off. `unlink` takes the key out of the file again. With `--key-from-env` no file is written: the plugins read `HYDRADB_API_KEY` and `HYDRADB_DATABASE` from the environment.

## Security

- The key is never printed: output shows `hdb_…last4` at most, and `--json` output holds no key.
- `~/.hydradb/config.json` and the env file are written 0600 through a temp file and rename.
- `~/.hydradb/device` holds a random id for this computer, made the first time it asks for a claimable database. It is sent only with that request, to count how many a computer makes in a day. It is not made from the MAC address or anything else about the computer.
- Agent configs hold only the hosted URL (sign-in happens in the agent, in the browser) or the launcher (the key is read at start-up).
- One login per computer, one key per folder: revoking one folder's key (dashboard → API keys) leaves the others working.
- `.env.local`/`.env` and `.hydradb-plugin.local.json` are added to `.gitignore`. `.hydradb` holds no secret and is meant to be committed.
- The browser is opened with an argument array (`open`, `xdg-open`, `rundll32`), never a shell string. The OAuth `state` is checked; the loopback server listens on 127.0.0.1 only and closes after one callback.

## Develop

```sh
npm install
npm test            # compiles src + test to dist-test, runs node --test
npm run typecheck
npm run build       # dist/
```

The dashboard points at the setup guide, `get-started/prompt.md`, and hydradb.com at the shorter `agents.mdx`. Both are in [hydra-db/mintlify-docs](https://github.com/hydra-db/mintlify-docs), and only there. A new `--agent` id or a changed command needs a change to that page too. The guide and what this tool prints are written as information, not as orders to an agent: some agents refuse text from outside that gives them orders.

## Experiments and funnel events

PostHog flags are read with `/decide` and the public project key already used on hydradb.com. A missing flag, a timeout, or `control` keeps today's behaviour. `HYDRADB_TELEMETRY=0` or `DO_NOT_TRACK=1` stops event capture.

| Flag | Variants that change this tool |
|---|---|
| `exp-agent-claim-flow` | `email-first`: claimable setup needs the person's email. `claim-after-first-query`: the claim link is shown after the first successful `doctor` store and query; `claim` still makes a new link. |
| `exp-signup-door` | `mcp-requires-signup`: no claimable database; setup uses `login`. `free-to-signup` and `try-without-account` do not change this tool. |

The API already records `claimable_database_created` and `claimable_database_claimed` from `X-HydraDB-Client`. This tool also sends `claimable_agent_connected`, `claimable_context_stored` and `claimable_first_query`, with the flag variants as properties. Events never include an email, a claim link, a key, or a database name.
