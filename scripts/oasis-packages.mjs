/**
 * Oasis packages envoy-harness ships and tests against.
 *
 * `@oasiswww/browser` is a production dependency so a packaged harness
 * always carries the engine. Playwright packages stay optional.
 */

export const OASIS_BROWSER_PACKAGE = "@oasiswww/browser";
export const OASIS_PLAYWRIGHT_PACKAGE = "@oasiswww/playwright";

export const OASIS_NATIVE_PACKAGES = {
  "darwin-arm64": "@oasiswww/browser-darwin-arm64",
  "win32-x64": "@oasiswww/browser-win32-x64",
  "win32-arm64": "@oasiswww/browser-win32-arm64",
  "linux-x64": "@oasiswww/browser-linux-x64",
  "linux-arm64": "@oasiswww/browser-linux-arm64",
};

export function oasisNativePackageName(
  platform = process.platform,
  arch = process.arch,
) {
  return OASIS_NATIVE_PACKAGES[`${platform}-${arch}`];
}
