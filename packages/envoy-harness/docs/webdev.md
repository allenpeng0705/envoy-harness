# Web app agent capabilities

Envoy-harness can drive **Vite / React / Next / SPA** UI-debug loops with the
**Oasis** browser engine, optional remote browser workers over the mesh, and
the existing jobs/PTY path for long-lived `dev` servers.

Chromium and Obscura are not used. Oasis is a JavaScript engine that runs in
Node.js. The default path is the native Oasis SDK (`oasis_native`). The `oasis serve`
backend remains available for canvas drawing, grid captures, and localization. Playwright (`playwright-core` + `@oasiswww/playwright`) is the
compatibility client for locators, `page.evaluate`, existing scripts,
console/network capture, and the headed viewer.

For Flutter / RN / native device loops, see [`mobile.md`](./mobile.md).

## Tool selection

`oasis_*` and `browser_*` are on the default catalog. The model selects them
when a task needs a browser. Hosts do not need a Tools=Browser chip or a
named preset before the first web task.

The `webdev` preset remains available when a host wants the session to start
with network access and frontend cache roots already expanded:

```bash
envoy-harness --permission-preset webdev --repl
# or in config.toml:
# permission_preset = "webdev"
# or REPL: /preset webdev
# or ACP/SDK: session/set_policy { "preset": "webdev" }
```

The `webdev` preset sets:

| Axis | Value |
|---|---|
| `permissionMode` | `workspace-write` |
| `askForApproval` | `on-request` |
| `autoRun` | `safe-only` |
| `networkAccess` | `true` |
| Extra `writableRoots` | `node_modules/.vite`, `node_modules/.cache`, `.next`, `dist`, `.nuxt`, `.output`, `.svelte-kit`, `playwright-report`, `test-results` |

### Running `oasis_*` and `browser_*`

The model may call these tools under `read-only`, `workspace-write`, or
`danger-full-access`. Each browser tool call receives webdev writable
roots and `networkAccess` in its own tool context. The session policy
stays unchanged, so shell commands and other tools keep their existing
permissions. Use the `webdev` preset when shell commands also need
network access and frontend cache roots. Direct library callers without
a sandbox policy still need `ENVOY_WEB_TOOLS=1`.

`mobile` and `webdev` share sandbox/approval/auto-run axes. Hosts should keep
the named preset (`Agent.getPermissionPreset` / ACP `get_policy`) rather than
inferring from axes alone.

## Browser tools

`@oasiswww/browser` ships with envoy-harness and tracks the newest published
Oasis engine (`pnpm oasis:update` / `node scripts/update-oasis.mjs`).
Playwright compatibility packages stay optional:

```bash
npm i @oasiswww/playwright playwright-core
```

Oasis is pre-alpha and proprietary (evaluation license). Supported hosts:
macOS Apple Silicon, Windows x64/ARM64, Linux x64/ARM64 (headless). The
headed viewer is macOS/Windows only.

Native-first: register and call `oasis_native` for the default loop. Keep
`oasis_browser` and `browser_*` for Playwright compatibility. Native and
Playwright sessions are separate; do not mix handles or revisions.

| Tool | Role |
|---|---|
| `oasis_native` | **Default.** Native Oasis SDK or `oasis serve`: browsing, events, watchers, iframes, authentication, exports, scenarios, capture, downloads |
| `oasis_batch` | Process up to 20 URLs or HTML documents in isolated pooled pages |
| `oasis_print` | One-shot VMPrint PDF / PNG / SDL / SDL JSON / HTML |
| `oasis_visual_diff` | Compare two workspace PNG screenshots |
| `oasis_markdown_pdf` | Markdown → VMPrint vector PDF |
| `oasis_browser` | Playwright compatibility: 37 actions, locators, `page.evaluate`, live PDF, standard CDP, and `Oasis.*` CDP |
| `browser_navigate` | Playwright compatibility: open/goto URL; wait for load (`wait_until`, `timeout_ms`, `headed`) |
| `browser_snapshot` | Playwright compatibility: Oasis SDL scene + `@eN` / `eN` refs |
| `browser_click` / `browser_type` / `browser_press` | Playwright compatibility: CSS selector or snapshot ref |
| `browser_screenshot` | Playwright compatibility: PNG → **vision** multimodal tool result |
| `browser_console` | Playwright compatibility: recent console messages / errors |
| `browser_network` | Playwright compatibility: recent request/response summary |
| `browser_close` | Playwright compatibility: close page/context for this agent session |

### Session behavior

- Default native session: one isolated Oasis SDK child per agent session id.
  Launch with `oasis_native action=launch`. Set `options.backend="serve"` for
  pen strokes, coordinate clicks, grid captures, or initial locale and timezone.
  Trusted local URLs need `options.allowPrivateNetwork=true`.
- Native sessions close after 30 minutes of inactivity, except while handed to
  the user through the viewer. Printing, batches, and rendered web fetching use
  warm pools that close after two minutes of inactivity.
- Playwright compatibility session: one Oasis child + Playwright CDP page
  per agent cwd + session id. Loopback URLs auto-enable private-network
  access on that path. RFC1918 / metadata addresses stay blocked.
- **Headless by default.** Use `oasis_native action=viewer` with
  `params.operation="show"` to hand an SDK page to the user. Automation pauses
  until the viewer is hidden. Playwright compatibility also supports
  `browser_navigate` with `headed: true`. Linux has no Oasis viewer.
- `wait_until: networkidle` is mapped to `load` (Oasis settles the page).
- Snapshot refs are Oasis handles (`@e3`). Native revisions are not
  interchangeable with Playwright compatibility revisions.
- Long `vite` / `next dev` / builds should use **jobs / PTY** (`bash`
  background, `job_*`, `terminal_*`) — do not block the turn on the server.

### Host configuration

| Setting | Effect |
|---|---|
| `ENVOY_OASIS_NATIVE_BACKEND=serve` | Use `oasis serve` as the default native backend |
| `ENVOY_OASIS_PRINT_POOL=0` | Use dedicated processes for printing |
| `ENVOY_OASIS_AUTH_DIR=<directory>` | Change where saved authentication is stored; default `~/.config/envoy-harness/oasis-auth` |
| `ENVOY_OASIS_MCP=1` | Register the optional official Oasis MCP tools as `mcp__oasis__*`; restart the host to register them |
| `ENVOY_OASIS_MCP_DEFERRED=1` | With `ENVOY_OASIS_MCP=1`, make the official MCP tools discoverable through `tool_search`, keeping `oasis_native` as the default |

Library hosts can call `configureOasisTools()` to set `nativeBackend`,
`maxTotalNativeSessions`, `maxNativeSessionsPerAgent`, `idleSessionTimeoutMs`,
and `allowPlaywrightServer`. The external Playwright server and official Oasis
MCP integration are disabled by default. Review mode blocks browser tools,
official Oasis MCP tools, and rendered `web_fetch`.

`web_fetch` supports `render: "http"` (default), `"oasis"`, and `"auto"`.
See the bundled `oasis-native` and `oasis-browser` skills for action examples.

## Skills

The CLI, MCP server, mesh adapter (for tasks that can read files), and
local sub-agents provide `skill_list` and `skill` to discover and load
these instructions. Local CLI sub-agents inherit the parent's skill catalog.

Bundled under `packages/envoy-harness/skills/` (package skill root
`package:envoy`):

| Skill | When |
|---|---|
| `vite-react` | Native-first Vite + React HMR / Vitest; Playwright e2e as compatibility |
| `nextjs` | Native-first App Router, `next dev` / `next build` |
| `frontend-debug` | Generic SPA / static / Storybook loop on `oasis_native` |
| `oasis-browser` | Entry playbook: native-first `oasis_native`, then Playwright compatibility |
| `oasis-playwright-testing` | Playwright locators and scripts on Oasis |
| `oasis-print-publishing` | VMPrint PDF/PNG/SDL publishing |
| `oasis-spatial-apps` | SDL-first forms, overlays, canvas drag |
| `oasis-photopea` | Photopea / Photoshop-class canvas apps |
| `oasis-web-research` | Evidence-backed research on rendered pages |
| `oasis-structured-data` | Tables/lists/cards → JSON/CSV |
| `oasis-visual-qa` | Screenshot and layout QA |
| `oasis-report-builder` | Compose and publish reports |
| `oasis-web-debug` | Console, network, SDL debug |
| `oasis-profile-sessions` | Profiles, cookies, isolated sessions |
| `oasis-native` | Default native Oasis SDK and `oasis serve` loop |

## Vision bridging

Same multimodal path as mobile screenshots: Anthropic `tool_result` image
blocks / OpenAI-compatible follow-up `image_url` parts. WebUI renders tool
images in the transcript.

## Remote browser worker (mesh)

On a host with Oasis (add the Playwright client packages when compatibility tools are needed):

```bash
envoy-peer serve --port 8123 --peer-id web-lab \
  --adapter ./path-to-envoy-harness-adapter.mjs \
  --browser-worker --advertise
```

Laptop agent:

```bash
envoy-harness --repl --peers web-lab@192.168.1.10:8123 --permission-preset webdev
```

Route long UI debug with `task` toward capability `browser-worker` / skill
`browser-debug` (`preferred_peer_id` or capability tag). Prefer `oasis_native`
on that peer. Adapter skill `browser-debug` still exposes the Playwright
compatibility `browser_*` surface. Helpers: `src/web/browser-worker.ts`.

See also [`distributed-collaboration.md`](./distributed-collaboration.md) §1.3.

## Smoke test

```bash
ENVOY_WEB_SMOKE=1 pnpm --filter @envoymesh/envoy-harness test test/web/smoke.test.ts
```

## Out of scope (v1)

- Replacing Cursor’s IDE MCP Playwright (builtins are for the harness agent loop)
- Cloud browser farms / full Lighthouse CI productization
- Appium / Selenium stacks
- Cloud Oasis farms and headed Linux viewers
