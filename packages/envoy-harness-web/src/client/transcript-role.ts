/** Friendly bubble headers (Wave 10 role chrome). */
export function transcriptRoleLabel(role: string): string {
  switch (role) {
    case "user":
      return "You";
    case "assistant":
      return "Agent";
    case "system":
      return "System";
    case "tool":
      return "Tool";
    case "status":
      return "Status";
    default:
      return role;
  }
}
