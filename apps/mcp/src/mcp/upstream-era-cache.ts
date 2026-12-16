import type { Client, PriorDiscovery } from "@modelcontextprotocol/client";
import { setBoundedCacheEntry } from "../lib/bounded-cache";

// The era of an upstream is a property of its deployment, so the verdict is
// remembered per endpoint (origin + path) for a bounded TTL: an upgrade is
// picked up within one TTL, and any failed call evicts the entry so the next
// call re-probes. Only verdicts from a successful connect are stored.
const ERA_TTL_MS = 10 * 60 * 1000;
const MAX_ERA_ENTRIES = 100;
export const upstreamEras = new Map<
	string,
	{ prior: PriorDiscovery; expiresAt: number }
>();

export function eraKey(url: string): string {
	try {
		const u = new URL(url);
		return `${u.origin}${u.pathname}`;
	} catch {
		return url;
	}
}

export function rememberedEra(key: string): PriorDiscovery | undefined {
	const entry = upstreamEras.get(key);
	if (!entry) return undefined;
	if (entry.expiresAt > Date.now()) return entry.prior;
	upstreamEras.delete(key);
	return undefined;
}

export function rememberEra(key: string, client: Client): void {
	const era = client.getProtocolEra();
	const discover = client.getDiscoverResult();
	const prior: PriorDiscovery | undefined =
		era === "legacy"
			? { kind: "legacy" }
			: era === "modern" && discover
				? { kind: "modern", discover }
				: undefined;
	if (!prior) return;
	setBoundedCacheEntry(
		upstreamEras,
		key,
		{ prior, expiresAt: Date.now() + ERA_TTL_MS },
		MAX_ERA_ENTRIES,
	);
}

/** Test-only: forget every remembered upstream protocol era. */
/** @internal */
export function resetUpstreamEraCache(): void {
	upstreamEras.clear();
}
