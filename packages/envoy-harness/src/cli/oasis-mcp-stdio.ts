import { runExternalOasisMcpServer, type OasisExternalMode } from "../mcp/oasis-external-server.js";

const [cwd, mode] = process.argv.slice(2);
if (
  !cwd ||
  (mode !== "read-only" && mode !== "workspace-write" && mode !== "danger-full-access")
) {
  process.stderr.write("Usage: oasis-mcp-stdio <workspace> <read-only|workspace-write|danger-full-access>\n");
  process.exitCode = 2;
} else {
  await runExternalOasisMcpServer({ cwd, mode: mode as OasisExternalMode });
}
