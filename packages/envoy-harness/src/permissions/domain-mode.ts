/** Sandbox modes that let the model call domain tools without a named preset. */
export function sandboxModeAllowsDomainTools(mode?: string): boolean {
  return (
    mode === "read-only" ||
    mode === "workspace-write" ||
    mode === "danger-full-access"
  );
}
