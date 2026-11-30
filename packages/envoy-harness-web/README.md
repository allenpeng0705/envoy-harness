# `@envoymesh/envoy-harness-web`

**Browser WebUI** for `envoy-harness` — the primary GUI entry.

Chat, permissions, model/policy settings, session resume, mesh status, and
EHUI panels over ACP WebSocket. **EnvoyMesh is not required.**

→ Full monorepo guide: [root README](../../README.md#how-to-use-the-webui) ·
[Build + run (CLI / WebUI)](../envoy-harness/docs/build-and-run.md)
---

## Start

From the monorepo root (fresh clone needs a workspace build first — packages
resolve each other through `dist/`):

```sh
pnpm install
pnpm run build

# Recommended while developing (tsx + Vite middleware if client dist missing)
pnpm --filter @envoymesh/envoy-harness-web start -- \
  --provider openai --model gpt-4o --persist

# Same via Package 1 CLI
pnpm envoy -- web --provider openai --model gpt-4o --persist
# or, after a global/link install:  envoy-harness web …

# Don’t open a browser tab; force Vite middleware mode
pnpm envoy -- web --dev --no-open --port 5177
```

Then open **http://127.0.0.1:5177/**

Each browser tab opens `/ws/acp`; the Node bridge spawns one
`envoy-harness --acp` child process. Put API keys in the **shell env** on that
Node host (or `config.toml`) — not in the browser.

### Flags

| Flag | Meaning |
|---|---|
| `--port <n>` | HTTP port (default `5177`) |
| `--host <addr>` | Bind address (default `127.0.0.1`) |
| `--cwd <path>` | Working directory for tools |
| `--provider` / `--model` | Forwarded to `--acp` |
| `--base-url <url>` | Forwarded to `--acp` (OpenAI-/Anthropic-compatible) |
| `--persist` | Persist sessions (resume in Settings / EHUI) |
| `--no-subagents` | Disable default local parallel `task` |
| `--peers id@host:port` | Standalone TCP peers (repeatable) |
| `--dev` | Force Vite middleware mode |
| `--no-open` | Do not open a browser tab |

Put API keys in the **shell env** or config.toml on the Node host — never
in browser storage. Optional `OPENAI_BASE_URL` / `--base-url` / Settings →
Base URL routes `openai`/`anthropic` to compatible gateways.

---

## Using the UI

Three-column shell (inspired by deepseek-harness, Envoy branding):

| Area | Purpose |
|---|---|
| **Left · Sessions** | Filter, archive, pin/rename/delete, project groups, **Open project…**, Settings |
| **Center · Chat** | Session tabs + nested split panes (per-pane tabs), Lexical composer, docks, context chrome |
| **Right · Details** | Mesh · Tools · Files · Preview · Terminal · Schedule · Goals |
| **Permissions / ask_user** | Permission dock + ask_user dock (recommended / multi / multiline) |
| **Wave 10 UX** | Collapsible context docks, mobile Sessions/Chat/Details nav, transcript search, shortcuts (`?`) |
| **Settings** | Tabs: Model · Permissions · Appearance |
| **Connection** | Connecting / connected / disconnected; Reconnect |

**Parity roadmap** (remaining gaps vs deepseek-harness web, wave-by-wave):
[`docs/webui-deepseek-parity.md`](../envoy-harness/docs/webui-deepseek-parity.md).

**Long runs:** start with `--persist`, use **Stop** when needed, and Reconnect
if the ACP child dies (auto-backoff + manual button). Resume hydrates the
transcript from `session/load`. While the agent is busy, **Enter** / **Queue**
enqueues the next message. Fonts use system stacks (no CDN — works offline).

**Projects.** The server's `--cwd` is only the *default* project. **Open
project…** adds any directory to a durable list
(`~/.config/envoy-harness/workspaces.json`, override with
`ENVOY_WORKSPACES_FILE`) and starts a session there; the sidebar groups
sessions by project. Removing a project forgets it and never deletes the
directory. An added path must exist and be a directory.

**Parallel sub-agents:** on by default. Ask the model to use `task`; watch
the Mesh tab. Opt out with `--no-subagents`.

**Background sub-agents:** ask the model for `task { run_in_background: true }`
(optionally `background_mode: "continuable"` to keep the child alive). The
Mesh tab lists each child with its status, and — when the child is still
steerable — an inline message box and an **Interrupt** button. Ids shown there
are the full handle ids the control calls need.

---

## Distributed peers (LAN / WAN)

```sh
# Machine A — worker
pnpm --filter @envoymesh/envoy-harness-peer exec \
  tsx bin/envoy-peer.ts serve --port 8123 --peer-id alice

# Machine B — this WebUI
envoy-harness web --persist --peers alice@192.168.1.20:8123 \
  --provider openai --model gpt-4o
```

Use a public IP the same way for WAN. Open the **Mesh** details tab (and
Tools → Team / Trace) to inspect the cluster.

Details: [root README — Distributed](../../README.md#distributed-features-no-envoymesh-required) ·
[`envoy-harness-peer` README](../envoy-harness-peer/README.md).

---

## Develop

```sh
# From monorepo root
pnpm run build                                          # workspace dist/ (once / after dep changes)
pnpm --filter @envoymesh/envoy-harness-web test
pnpm --filter @envoymesh/envoy-harness-web typecheck
pnpm --filter @envoymesh/envoy-harness-web build         # tsc server + vite client → dist/
pnpm --filter @envoymesh/envoy-harness-web start -- --dev   # force Vite HMR even if dist/ exists
```

```text
Browser  --JSON-RPC / WebSocket-->  Node bridge  --stdio ACP-->  envoy-harness --acp
```

## License

Apache-2.0
