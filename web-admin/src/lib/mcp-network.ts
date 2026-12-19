/**
 * How a confined stdio MCP server reaches the network, as the console names it. The service reports `direct`,
 * `offline` or `proxy:<port>`. The port belongs to the loopback forwarder in front of the proxy and is never shown;
 * a value this console does not know is named as unknown, never printed.
 */
export type ConfinementRoute = "proxy" | "direct" | "offline" | "other";

export function confinementRoute(network: string): ConfinementRoute {
  if (network === "proxy" || network.startsWith("proxy:")) return "proxy";
  if (network === "direct" || network === "offline") return network;
  return "other";
}
