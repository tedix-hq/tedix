import type { McpInboundClientPolicy } from "@tedix/api-contract/schemas/mcp-grant";

export type InboundClientPolicyEntry =
	McpInboundClientPolicy["entries"][number];
export type InboundClientIdentity = Pick<
	InboundClientPolicyEntry,
	"mcpServerId" | "clientId"
>;

/** Apps without a published identity are allowed for this long by default. */
export const TEMPORARY_ALLOW_DAYS = 90;

export function sameClient(
	entry: InboundClientIdentity,
	other: InboundClientIdentity,
) {
	return (
		entry.mcpServerId === other.mcpServerId && entry.clientId === other.clientId
	);
}

export function isLive(entry: InboundClientPolicyEntry) {
	return !entry.expiresAt || Date.parse(entry.expiresAt) > Date.now();
}

export function isClientAllowed(
	policy: McpInboundClientPolicy,
	item: InboundClientIdentity,
) {
	return policy.entries.some(
		(entry) => sameClient(entry, item) && isLive(entry),
	);
}
