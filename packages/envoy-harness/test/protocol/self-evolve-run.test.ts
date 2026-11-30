import { describe, expect, it, vi } from "vitest";

import {
  ACP_PROTOCOL_VERSION,
  attachAcpServer,
  createFakeSessionBackend,
  createInProcessJsonRpcPair,
  JsonRpcError,
} from "../../src/protocol/index.js";

describe("ACP self-evolve/run", () => {
  it("dispatches to backend.runSelfEvolve (shadow by default)", async () => {
    const runSelfEvolve = vi.fn(async (params?: { commit?: boolean }) => ({
      kept: false,
      version: 1,
      hypothesis: "no actionable hypothesis",
      status: "reverted" as const,
      passRateBefore: 0,
      passRateAfter: 0,
      nRuns: 0,
      rulesetHash: "h",
      shadowMode: params?.commit !== true,
      signedWith: "sha256" as const,
    }));

    const pair = createInProcessJsonRpcPair();
    const backend = {
      ...createFakeSessionBackend(),
      runSelfEvolve,
    };
    const dispose = attachAcpServer({
      connection: pair.server,
      backend,
    });

    const init = (await pair.client.request("initialize", {})) as {
      protocolVersion: number;
    };
    expect(init.protocolVersion).toBe(ACP_PROTOCOL_VERSION);

    const result = (await pair.client.request("self-evolve/run", {})) as {
      shadowMode: boolean;
      signedWith: string;
      version: number;
    };
    expect(runSelfEvolve).toHaveBeenCalledWith({});
    expect(result.shadowMode).toBe(true);
    expect(result.signedWith).toBe("sha256");
    expect(result.version).toBe(1);

    await pair.client.request("self-evolve/run", {
      commit: true,
      pull: true,
      peerId: "p1",
    });
    expect(runSelfEvolve).toHaveBeenLastCalledWith({
      commit: true,
      pull: true,
      peerId: "p1",
    });

    dispose();
    pair.close();
  });

  it("errors with METHOD_NOT_FOUND when backend lacks runSelfEvolve", async () => {
    const pair = createInProcessJsonRpcPair();
    attachAcpServer({
      connection: pair.server,
      backend: createFakeSessionBackend(),
    });
    await pair.client.request("initialize", {});
    try {
      await pair.client.request("self-evolve/run", {});
      expect.unreachable("expected METHOD_NOT_FOUND");
    } catch (err) {
      expect(err).toBeInstanceOf(JsonRpcError);
      expect((err as JsonRpcError).code).toBe(-32601);
    }
    pair.close();
  });
});
