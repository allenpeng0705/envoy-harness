---
name: vite-react
description: Debug and ship Vite + React SPAs with native-first Oasis tools, npm scripts, and background jobs.
when-to-use: When working on a Vite React project (vite.config), fixing UI bugs with screenshots, or iterating on HMR after component edits.
---

# Vite + React loop

## Prerequisites

- Oasis / browser tools are available by default. Browser tools receive Vite/Next cache roots and network access for that call only. For dev servers and builds, use the `webdev` preset or request sandbox escalation.
- Oasis ships with envoy-harness (`@oasiswww/browser`). Add `@oasiswww/playwright playwright-core` only when you need the Playwright compatibility tools. Chromium is not used.
- Long `npm run dev` / builds: prefer `bash` with background jobs / `job_*` / PTY — do not block the turn on the dev server.

## Standard loop

1. From the project root: `npm install` if needed, then start `npm run dev` (or `pnpm dev` / `yarn dev`) in a **background job**.
2. Read the job output for the local URL (usually `http://localhost:5173`).
3. Load `oasis-browser`, then `oasis_native action=launch url=http://localhost:5173 options={allowPrivateNetwork:true}`.
4. After UI edits (HMR): `oasis_native action=observe` → `find` → `call` `Oasis.clickHandle` / `Oasis.typeIntoHandle` / `Oasis.pressKey`, then `oasis_native action=capture` for a PNG.
5. Use `browser_*` or `oasis_browser` only when you need Playwright compatibility: CSS/ARIA locators, `page.evaluate`, `browser_console`, or `browser_network`.
6. Unit/component tests: `npm test` / Vitest when present. E2E: project Playwright tests if configured.
7. `oasis_native action=close` when finished with the native session.

## Tips

- Prefer Oasis SDL handles (`@eN`) and the native revision over brittle CSS.
- Keep the Vite server in a job; restart only when config / env changes.
- Use `oasis_native action=viewer params={operation:"show"}` when a visible Oasis window is required on macOS/Windows. Hide the viewer after the user finishes. Playwright compatibility also supports `browser_navigate` with `headed: true`.
- If Oasis is missing, tool errors name the install commands — do not invent a Selenium/Chromium stack.
- Full reference: `docs/webdev.md`.
