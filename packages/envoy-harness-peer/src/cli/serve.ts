/**
 * `envoy-peer serve` — start a standalone envoy-harness peer.
 *
 * The peer server is the MAP-over-JSON-RPC server
 * (`createPeerServerHandler`) behind a real TCP socket. A user who wants
 * a peer on another machine runs:
 *
 *   envoy-peer serve --port 8123 --adapter ./my-adapter.mjs \
 *     --peer-id peer-1 --model deepseek-chat
 *
 * Without `--adapter`, a built-in **demo adapter** answers (echo-style),
 * so the CLI is runnable out of the box for smoke tests / team-runner
 * experiments — mirroring the ACP server's demo backend.
 *
 * **Why this lives in the peer package, not `envoy-harness`:** Package 1
 * must not depend on the peer package (the peer package depends on
 * Package 1). The binary is `envoy-peer` (from
 * `@envoymesh/envoy-harness-peer`), not an `envoy-harness` subcommand.
 */

import { createServer, type Server, type Socket } from "node:net";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

import {
  JsonRpcConnection,
  resolveVerdictHonestyPreset,
  VERSION,
} from "@envoymesh/envoy-harness";
import type {
  AgentAdapter,
  BuildManifestInput,
  ExecuteInput,
  VerifyInput,
} from "@envoymesh/agent-adapter";
import type {
  CapabilityManifest,
  SignedAgentResult,
  Verdict,
} from "@envoymesh/protocol";

import { createPeerServerHandler } from "../server.js";
import {
  MdnsAdvertiser,
  resolveAdvertiseAddress,
} from "../mdns/index.js";

export interface PeerServeArgs {
  host: string;
  port: number;
  adapterFile?: string;
  peerId: string;
  model?: string;
  ownerId?: string;
  verifyAfterExecute?: boolean;
  maxVerifyAfterExecute?: number;
  /**
   * Publish an mDNS/DNS-SD record so LAN peers running
   * `--discovery mdns` find this peer without `--peers` config.
   */
  advertise?: boolean;
  /** Address to advertise (default: the first private LAN IPv4). */
  advertiseAddress?: string;
  /**
   * Advertise capability `device-worker` (mobile Simulator/Emulator host).
   * Implies including that tag in mDNS TXT when `--advertise` is set.
   */
  deviceWorker?: boolean;
  /**
   * Advertise capability `browser-worker` (Oasis + Playwright client host).
   * Implies including that tag in mDNS TXT when `--advertise` is set.
   */
  browserWorker?: boolean;
  /** Extra capability tags (repeatable via `--capability <tag>`). */
  capabilities?: string[];
  help?: boolean;
}

export interface PeerServeIo {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

/** Parse `envoy-peer serve` argv (throws on unknown flags). */
export function parseServeArgs(argv: readonly string[]): PeerServeArgs {
  const args: PeerServeArgs = {
    host: "0.0.0.0",
    port: 8123,
    peerId: "envoy-peer",
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case "--help":
      case "-h":
        args.help = true;
        break;
      case "--host":
        args.host = requireValue(argv, ++i, "--host");
        break;
      case "--port":
        args.port = Number(requireValue(argv, ++i, "--port"));
        if (!Number.isInteger(args.port) || args.port < 0 || args.port > 65_535) {
          throw new Error(`--port must be an integer in [0, 65535]`);
        }
        break;
      case "--adapter":
        args.adapterFile = requireValue(argv, ++i, "--adapter");
        break;
      case "--peer-id":
        args.peerId = requireValue(argv, ++i, "--peer-id");
        break;
      case "--model":
        args.model = requireValue(argv, ++i, "--model");
        break;
      case "--owner-id":
        args.ownerId = requireValue(argv, ++i, "--owner-id");
        break;
      case "--verify-after-execute":
        args.verifyAfterExecute = true;
        break;
      case "--advertise":
        args.advertise = true;
        break;
      case "--advertise-address":
        args.advertiseAddress = requireValue(argv, ++i, "--advertise-address");
        break;
      case "--device-worker":
        args.deviceWorker = true;
        break;
      case "--browser-worker":
        args.browserWorker = true;
        break;
      case "--capability": {
        const cap = requireValue(argv, ++i, "--capability");
        args.capabilities = [...(args.capabilities ?? []), cap];
        break;
      }
      case "--max-verify-after-execute": {
        const value = Number(requireValue(argv, ++i, "--max-verify-after-execute"));
        if (!Number.isInteger(value) || value < 0) {
          throw new Error("--max-verify-after-execute must be a non-negative integer");
        }
        args.maxVerifyAfterExecute = value;
        break;
      }
      default:
        throw new Error(`unknown flag: ${flag}`);
    }
  }
  return args;
}

function requireValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index];
  if (value === undefined) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

export const PEER_SERVE_HELP = `Usage: envoy-peer serve [options]

Start a standalone envoy-harness peer (MAP-over-JSON-RPC over TCP).

Options:
  --host <addr>              bind address (default 0.0.0.0)
  --port <n>                 listen port (default 8123)
  --adapter <file>           ESM module whose default export is an
                             AgentAdapter or a () => AgentAdapter factory.
                             Omit for the built-in demo adapter.
  --peer-id <id>             this peer's stable id (default "envoy-peer")
  --model <model>            advertised model for routing (e.g. deepseek-chat)
  --owner-id <owner>         advertised owner id (default: peer id)
  --verify-after-execute     run adapter.verify after every peer/submit and
                             include the combined verdict in the response
  --max-verify-after-execute <n>
                             cap auto-verifies per server lifetime (bounds
                             LLM-verifier cost; only meaningful with
                             --verify-after-execute)
  --advertise                publish an mDNS/DNS-SD record so LAN peers
                             running \`--discovery mdns\` find this peer with
                             no --peers config (needs a non-internal IPv4;
                             fails open with a warning)
  --advertise-address <ip>   address to publish (default: first private
                             LAN IPv4)
  --device-worker            advertise capability "device-worker" (mobile
                             Simulator/Emulator host for remote device_* )
  --browser-worker           advertise capability "browser-worker"
                             (Oasis host for remote browser_* )
  --capability <tag>         extra capability tag for routing (repeatable)
  --help                     show this help
`;

/** The built-in echo adapter so `envoy-peer serve` runs without args. */
export function createDemoAdapter(identity: { peerId: string; model?: string }): AgentAdapter {
  return {
    runtime: "envoy-harness",
    describeSkills: () => [
      {
        skillId: "demo",
        description: "Built-in demo skill: echoes the objective as a text result.",
        maxSensitivity: "public",
        tags: [],
      },
    ],
    buildManifest: async (input: BuildManifestInput): Promise<CapabilityManifest> => ({
      runtime: "envoy-harness",
      runtimeVersion: VERSION,
      peerId: input.peerId,
      ownerId: input.ownerId,
      issuedAt: new Date().toISOString(),
      ttlSeconds: 3600,
      skills: [
        { skillId: "demo", description: "demo", maxSensitivity: "public", tags: [] },
      ],
      reputationBySkill: {},
    }),
    execute: async (input: ExecuteInput): Promise<SignedAgentResult> => ({
      skillId: input.skillId,
      runtime: "envoy-harness",
      peerId: identity.peerId,
      correlationId: input.correlationId,
      content: [
        {
          kind: "text",
          text: `[demo ${identity.peerId}] ${input.objective}`,
        },
      ],
      citations: [],
      metrics: { durationMs: 0, costUsd: 0 },
      completedAt: new Date().toISOString(),
      signature: "",
    }),
    verify: async (_input: VerifyInput): Promise<Verdict[]> => [
      { kind: "pass", score: 1, confidence: "high" },
    ],
  };
}

/**
 * Load an adapter from `--adapter <file>`: ESM default export that is
 * either an `AgentAdapter` or a `() => AgentAdapter | Promise<AgentAdapter>`.
 */
export async function loadAdapterFromFile(
  file: string,
  cwd: string = process.cwd(),
): Promise<AgentAdapter> {
  const url = pathToFileURL(resolve(cwd, file)).href;
  const mod = (await import(url)) as { default?: unknown };
  const exported = mod.default;
  if (exported === undefined || exported === null) {
    throw new Error(`adapter module "${file}" has no default export`);
  }
  if (typeof exported === "function") {
    const created = await (exported as () => unknown | Promise<unknown>)();
    return created as AgentAdapter;
  }
  return exported as AgentAdapter;
}

export interface StartedPeerServer {
  port: number;
  server: Server;
  close(): Promise<void>;
}

/** Start a peer server on a real TCP socket. */
export async function startPeerServer(options: {
  adapter: AgentAdapter;
  identity: { peerId: string; model?: string; ownerId?: string };
  host?: string;
  port?: number;
  verifyAfterExecute?: boolean;
  maxVerifyAfterExecute?: number;
}): Promise<StartedPeerServer> {
  const server: Server = createServer((socket: Socket) => {
    const connection = new JsonRpcConnection({
      input: socket,
      output: socket,
      onRequest: createPeerServerHandler({
        adapter: options.adapter,
        identity: options.identity,
        ...(options.verifyAfterExecute !== undefined
          ? { verifyAfterExecute: options.verifyAfterExecute }
          : {}),
        ...(options.maxVerifyAfterExecute !== undefined
          ? { maxVerifyAfterExecute: options.maxVerifyAfterExecute }
          : {}),
      }),
    });
    // Tolerate client disconnects (ECONNRESET etc.) — an unhandled
    // connection "error" event would crash the whole peer server.
    connection.on("error", (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[peer] connection error: ${message}\n`);
    });
    socket.on("close", () => connection.close());
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 8123, options.host ?? "0.0.0.0", () => {
      server.removeListener("error", reject);
      resolvePromise();
    });
  });
  const address = server.address();
  const port =
    address !== null && typeof address === "object" ? address.port : options.port ?? 8123;
  return {
    port,
    server,
    close: () =>
      new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
      }),
  };
}

/**
 * Run `envoy-peer serve` until SIGINT/SIGTERM (or the server closes).
 * Returns an exit code (0 = clean).
 */
export async function runPeerServeCli(
  argv: readonly string[],
  io: PeerServeIo = { stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  let args: PeerServeArgs;
  try {
    args = parseServeArgs(argv);
  } catch (err) {
    io.stderr.write(`envoy-peer serve: ${(err as Error).message}\n`);
    return 2;
  }
  if (args.help) {
    io.stdout.write(PEER_SERVE_HELP);
    return 0;
  }

  let adapter: AgentAdapter;
  if (args.adapterFile !== undefined) {
    try {
      adapter = await loadAdapterFromFile(args.adapterFile);
    } catch (err) {
      io.stderr.write(
        `envoy-peer serve: failed to load --adapter: ${(err as Error).message}\n`,
      );
      return 1;
    }
  } else {
    io.stderr.write(
      "envoy-peer serve: no --adapter; using the built-in demo adapter (echo)\n",
    );
    adapter = createDemoAdapter({
      peerId: args.peerId,
      ...(args.model !== undefined ? { model: args.model } : {}),
    });
  }

  try {
    const started = await startPeerServer({
      adapter,
      identity: {
        peerId: args.peerId,
        ...(args.model !== undefined ? { model: args.model } : {}),
        ...(args.ownerId !== undefined ? { ownerId: args.ownerId } : {}),
      },
      host: args.host,
      port: args.port,
      ...(() => {
        // Explicit --verify-after-execute wins; else ENVOY_PEER_VERDICT_HONESTY.
        if (args.verifyAfterExecute === true) {
          return { verifyAfterExecute: true as const };
        }
        const honesty = resolveVerdictHonestyPreset();
        io.stdout.write(`envoy-peer serve: ${honesty.summary}\n`);
        return honesty.verifyAfterExecute
          ? { verifyAfterExecute: true as const }
          : {};
      })(),
      ...(args.maxVerifyAfterExecute !== undefined
        ? { maxVerifyAfterExecute: args.maxVerifyAfterExecute }
        : {}),
    });
    io.stdout.write(
      `envoy-peer serve: listening on ${args.host}:${started.port} (peer ${args.peerId}) — Ctrl-C to stop\n`,
    );
    if (args.deviceWorker === true) {
      io.stdout.write(
        "envoy-peer serve: device-worker mode — advertise capability device-worker; use an adapter with device_* tools (EnvoyHarnessAdapter + mobile preset)\n",
      );
    }
    if (args.browserWorker === true) {
      io.stdout.write(
        "envoy-peer serve: browser-worker mode — advertise capability browser-worker; use an adapter with oasis_* / browser_* tools (EnvoyHarnessAdapter + webdev preset)\n",
      );
    }

    // Optional LAN advertisement so `--discovery mdns` works with no
    // `--peers` config on the other machine. Fail-open by design: a
    // host with no reachable IPv4 (or multicast blocked) still serves
    // TCP clients that were configured explicitly.
    let advertiser: MdnsAdvertiser | undefined;
    if (args.advertise === true) {
      const address = args.advertiseAddress ?? resolveAdvertiseAddress();
      if (address === undefined) {
        io.stderr.write(
          "envoy-peer serve: --advertise skipped (no non-internal IPv4 address)\n",
        );
      } else {
        const capabilities: string[] = [...(args.capabilities ?? [])];
        if (args.deviceWorker === true && !capabilities.includes("device-worker")) {
          capabilities.push("device-worker");
        }
        if (
          args.browserWorker === true &&
          !capabilities.includes("browser-worker")
        ) {
          capabilities.push("browser-worker");
        }
        advertiser = new MdnsAdvertiser({
          info: {
            peerId: args.peerId,
            port: started.port,
            address,
            ...(args.model !== undefined ? { model: args.model } : {}),
            ...(capabilities.length > 0 ? { capabilities } : {}),
          },
          onError: (err) => {
            io.stderr.write(
              `envoy-peer serve: mDNS advertise unavailable (${err.message}); continuing without it\n`,
            );
          },
        });
        await advertiser.start();
        if (advertiser.running) {
          io.stdout.write(
            `envoy-peer serve: advertised as ${args.peerId} on ${address}:${started.port} (_envoy-harness._tcp.local)\n`,
          );
        }
      }
    }

    await new Promise<void>((resolvePromise) => {
      const stop = (): void => {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        advertiser?.stop();
        void started.close().then(() => resolvePromise());
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      started.server.once("close", () => {
        advertiser?.stop();
        resolvePromise();
      });
    });
    return 0;
  } catch (err) {
    io.stderr.write(`envoy-peer serve: ${(err as Error).message}\n`);
    return 1;
  }
}
