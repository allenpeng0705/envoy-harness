---
name: nextjs
description: Debug and ship Next.js apps with native-first Oasis tools, next dev/build, and background jobs.
when-to-use: When working on a Next.js project (next.config / app router), fixing UI bugs with screenshots, or verifying App Router pages in the browser.
---

# Next.js loop

## Prerequisites

- Oasis / browser tools are available by default. Browser tools receive `.next` cache roots and network access for that call only. For dev servers and builds, use the `webdev` preset or request sandbox escalation.
- Oasis ships with envoy-harness (`@oasiswww/browser`). Add `@oasiswww/playwright playwright-core` only when you need the Playwright compatibility tools. Chromium is not used.
- Long `next dev` / `next build`: prefer background jobs / `job_*` / PTY.

## Standard loop

1. From the project root: `npm install` if needed, then start `npm run dev` / `npx next dev` in a **background job**.
2. Read the job output for the local URL (usually `http://localhost:3000`).
3. Load `oasis-browser`, then `oasis_native action=launch url=http://localhost:3000 options={allowPrivateNetwork:true}`.
4. After UI edits: `oasis_native action=observe` → act with native `Oasis.*` calls → `oasis_native action=capture`.
5. Use `browser_console` / `browser_network` or `oasis_browser` when you need Playwright compatibility for RSC / `_next` failures.
6. Production check: `npm run build` (or `next build`) in a job; optionally `next start` and re-verify in the browser.
7. `oasis_native action=close` when done.

## Tips

- Prefer App Router conventions (`app/`, `layout.tsx`, `page.tsx`, server vs client components).
- Keep the Next server in a job; clear `.next` only when the cache is corrupt.
- Prefer native SDL handles and revisions over guessing layout from source alone.
- Full reference: `docs/webdev.md`.
