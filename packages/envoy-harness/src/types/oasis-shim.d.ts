/**
 * Ambient shims so typecheck succeeds when optional Oasis /
 * playwright-core packages are not installed. Runtime still
 * dynamic-imports the real modules.
 */
declare module "@oasiswww/browser" {
  const Oasis: unknown;
  export = Oasis;
}

declare module "@oasiswww/playwright" {
  export function startPlaywrightCdpServer(options: {
    browser: unknown;
    port?: number;
  }): Promise<{
    getInfo(): { browserWsUrl: string; httpBaseUrl: string };
    close(): Promise<void>;
  }>;
}

declare module "playwright-core" {
  export const chromium: {
    connectOverCDP(
      endpoint: string,
      options?: { timeout?: number },
    ): Promise<unknown>;
  };
}
