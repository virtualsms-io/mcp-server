/**
 * Shared MCP server "instructions" string.
 *
 * Passed as the `instructions` field in the Server constructor options
 * (both the stdio server in index.ts and the hosted HTTP server in
 * http-server.ts). The MCP SDK surfaces this string in the `initialize`
 * response so connecting agents get a concise usage guide automatically,
 * on top of the raw tool schemas.
 */
export const SERVER_INSTRUCTIONS = `VirtualSMS lets you receive SMS verification codes and rent numbers/proxies on demand.

SMS verification: find the service and country, check the price, create an order, then poll or wait for the SMS code to arrive. Cancel the order if you no longer need the number.

Rentals (two tiers):
- Full Access: local SIM inventory, usable for any service, longer durations.
- Platform: sourced via our global supplier network, locked to one chosen service, short durations.
Both tiers carry the same refund terms: cancel for a full refund within 20 minutes of purchase and before the first SMS arrives. After that a rental runs to its natural expiry. Some US Full Access rentals are non-refundable once purchased.
List availability and pricing before creating a rental. Extend an active rental if you need more time, or cancel it while it is still refundable.

Proxies: list the catalog, buy a proxy, and rotate it for a new IP when needed.

Account: check your balance and transaction history before spending, especially before buying numbers, rentals, or proxies.

Always check balance first. Standard is the default and the cheapest; its number waits up to 20 minutes for a code. Choose Priority (route: "priority") when the first attempt matters or a Standard attempt for the same service already failed. It has a higher success rate: it uses numbers with a proven record of receiving SMS and no recent problem history with that service. It costs more, waits up to 10 minutes for a code, and the number can be replaced free up to 3 times until a code arrives. If Priority is not available you get Standard at the Standard price; send fallback: "none" to get an error with no charge instead.`;
