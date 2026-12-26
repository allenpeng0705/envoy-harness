---
name: frontend-debug
description: Generic SPA UI debug loop — native-first Oasis observe/act/capture, with Playwright compatibility when needed.
when-to-use: When debugging any local web UI (Vite, Next, CRA, static HTML, Storybook) and you need a browser loop without a stack-specific skill.
---

# Frontend debug loop

## Prerequisites

- Oasis / browser tools are on the default catalog; the model selects them. The `webdev` preset is optional if you want network and frontend caches expanded at session start.
- Oasis ships with envoy-harness for `oasis_native` (`@oasiswww/browser`). Add `@oasiswww/playwright` and `playwright-core` when using `browser_*` or `oasis_browser`.
- Dev servers and builds run as **background jobs**.

## Standard loop

1. Identify how to serve the app (`npm run dev`, `npx serve dist`, Storybook, etc.) and start it in a job.
2. Load `oasis-browser`, then `oasis_native action=launch` to the local URL with `options.allowPrivateNetwork:true`.
3. Reproduce the bug: `oasis_native action=observe` → `find` → native `Oasis.clickHandle` / `Oasis.typeIntoHandle` / `Oasis.pressKey`.
4. Capture evidence with `oasis_native action=capture`. Use `browser_console` / `browser_network` only on the Playwright compatibility session.
5. Edit source with `read_file` / `edit` / `write`, wait for HMR or refresh via `oasis_native action=open`, re-verify.
6. `oasis_native action=close` when finished.

## Tips

- Prefer Oasis snapshot refs (`@eN`) and the native revision over brittle absolute CSS.
- Do not block the agent turn waiting on a long-lived server — use jobs.
- Use `oasis_native action=viewer params={operation:"show"}` when a visible Oasis window is required on macOS/Windows. Hide the viewer after the user finishes. Playwright compatibility also supports `browser_navigate` with `headed: true`.
- For remote browser hosts, route via mesh capability `browser-worker` / skill `browser-debug`.
- Full reference: `docs/webdev.md`.
