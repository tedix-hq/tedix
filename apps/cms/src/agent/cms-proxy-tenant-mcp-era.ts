import type { Client, PriorDiscovery } from "@modelcontextprotocol/client";

// Released Emdash serves MCP through the 2025-era SDK transport only, so an
// unseeded `versionNegotiation: 'auto'` connect pays a `server/discover` probe
// (answered with a 400 "Unsupported protocol version": a legacy signal) before
// the `initialize` handshake. The verdict is a property of the tenant's
// deployed Emdash, so it is remembered per endpoint URL (one tenant in one
// environment) for a bounded TTL: an Emdash upgrade to the 2026 revision is
// picked up within one TTL, and any failed call evicts the entry so the next
// call re-probes. Only verdicts from a successful connect are stored.
const TENANT_MCP_ERA_TTL_MS = 10 * 60_000;
const MAX_TENANT_MCP_ERA_ENTRIES = 256;
const tenantMcpEras = new Map<
	string,
	{ prior: PriorDiscovery; expiresAt: number }
>();

export function rememberedTenantMcpEra(
	url: string,
): PriorDiscovery | undefined {
	const entry = tenantMcpEras.get(url);
	if (!entry) return undefined;
	if (entry.expiresAt > Date.now()) return entry.prior;
	tenantMcpEras.delete(url);
	return undefined;
}

export function rememberTenantMcpEra(url: string, client: Client): void {
	const era = client.getProtocolEra();
	const discover = client.getDiscoverResult();
	const prior: PriorDiscovery | undefined =
		era === "legacy"
			? { kind: "legacy" }
			: era === "modern" && discover
				? { kind: "modern", discover }
				: undefined;
	if (!prior) return;
	tenantMcpEras.delete(url);
	if (tenantMcpEras.size >= MAX_TENANT_MCP_ERA_ENTRIES) {
		// Map iteration is insertion order: evict the oldest verdict.
		const oldest = tenantMcpEras.keys().next().value;
		if (oldest !== undefined) tenantMcpEras.delete(oldest);
	}
	tenantMcpEras.set(url, {
		prior,
		expiresAt: Date.now() + TENANT_MCP_ERA_TTL_MS,
	});
}

/** Test seam: forget every remembered tenant MCP protocol era. */
export function clearTenantMcpEras(): void {
	tenantMcpEras.clear();
}

export function forgetTenantMcpEra(url: string): void {
	tenantMcpEras.delete(url);
}
