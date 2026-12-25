---
name: oasis-playwright-testing
description: "Use for the Playwright compatibility path inside an Oasis session: locators, Node assert, inline and file-based scripts, and Playwright limits. Prefer oasis_native for Oasis-native capabilities. Load oasis-browser first."
when-to-use: "When testing a web app through Playwright locators, assertions, page.evaluate, or existing Playwright scripts on Oasis."
---

# Oasis Playwright testing

Load `oasis-browser` first for the shared session, revision, and safety rules. Use this skill only when the task needs the **Playwright compatibility path**: locators, assertions, `page.evaluate`, or existing Playwright scripts. Stay on `oasis_native` for the default Oasis loop.

## Workflow

1. Open the target with `oasis_browser action="open"` (use `options.allowPrivateNetwork:true` only for a trusted local target).
2. Write a Playwright async body for `oasis_browser action="playwright"`.
3. Use `page` and Playwright locators for stable role/label/name selectors.
4. Assert with the in-scope Node `assert` API.
5. Close the session when done.

Inline example:

```js
const email = page.getByLabel('Email')
await email.fill('ada@example.com')
await page.getByRole('button', { name: 'Save' }).click()
assert.equal(await page.locator('#status').textContent(), 'Saved')
return 'saved'
```

File example (`tests/login.playwright.js`):

```js
const email = page.getByLabel('Email')
await email.fill('ada@example.com')
await page.getByRole('button', { name: 'Sign in' }).click()
assert.equal(await page.locator('#status').textContent(), 'Signed in')
return 'login passed'
```

```text
oasis_browser action=playwright options={file:"tests/login.playwright.js"}
```

The file is an async function body, not a standalone module. `options.code` and `options.file` are mutually exclusive. `assert`, `page`, `context`, `browser`, `cdp`, `session`, and `helpers` are in scope. Use `await import(...)` inside the body for other Node modules.

## Choosing locators

- Use `getByRole`, `getByLabel`, `getByText`, and `locator` when selectors are stable.
- Use SDL `find`/`observe` + revisions when geometry shifts, when a control has no reliable accessible name, or when you need occlusion/visibility truth.
- You can mix both in one session: use Playwright to drive and assert, then `observe` before an SDL action that needs a fresh revision.
- `page.goto()` navigates the current page and invalidates old SDL revisions. Re-observe after navigation.

## Assertions

`assert` is Node's strict assertion API:

```js
assert.equal(actual, expected)
assert.deepEqual(actual, expected)
assert.match(text, /pattern/)
assert.ok(value)
```

For Playwright-style `expect`, install your own assertion library and load it inside the body with `await import(...)`.

## Limits

- The plugin exposes the Playwright API in a policy-controlled Oasis session; it does not bundle the `@playwright/test` runner.
- Creating new pages/contexts and changing download behavior through the escape hatch are blocked.
- Timeouts stop waiting but do not forcibly cancel already-running page code. A timed-out script blocks later page actions until it settles; close the session if needed.
- The Playwright bridge exposes six native `Oasis.*` CDP methods. Standard Playwright APIs and CDP domains are available.
- Oasis is pre-alpha; some sites/features are not Chrome-compatible.

See `docs/PLAYWRIGHT.md` for the full guide.
