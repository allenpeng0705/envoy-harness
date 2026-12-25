export function createOasisRequestPolicy(opts?: {
  allowPrivateNetwork?: boolean;
  blockedHostnames?: ReadonlyArray<string>;
}): (request: {
  url: string;
  resolvedAddresses?: readonly string[];
}) => "allow" | { action: "deny"; reason: string };
