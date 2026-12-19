import {
	CLIENT_CAPABILITIES_META_KEY,
	CLIENT_INFO_META_KEY,
	PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/client";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	MCP_METHOD_HEADER,
	MCP_MODERN_PROTOCOL_VERSION,
	MCP_PROTOCOL_VERSION_HEADER,
} from "@tedix/mcp-shared/protocol";
import {
	MODERN_CLIENT_INFO,
	statelessClientCapabilities,
} from "./client-capabilities";
import type {
	DiscoveryNegotiation,
	StatelessRequestContext,
} from "./connections";
import {
	discoveryEndpoint,
	discoveryDigest,
	requestHeadersIdentity,
	normalizeDeclaredExtensions,
	DISCOVERY_NEGOTIATION_TTL_MS,
	MAX_DISCOVERY_NEGOTIATION_TTL_MS,
	TRANSIENT_DISCOVERY_NEGOTIATION_TTL_MS,
} from "./discovery-cache";
import { guardedMcpFetch } from "./managed-fetch";
import { parseMcpResponsePayload } from "./stateless-response";
import type { McpServerConfig } from "./types";

export interface DiscoveryCacheEvent {
	outcome: "hit" | "miss";
	endpoint: string;
	modern: boolean;
	ttlMs: number;
	/** Stable SHA-256 of the discovery result, never of request headers. */
	digest?: string;
}

export function createStatelessRequestContextResolver(
	resolveRequestHeaders: (
		config: McpServerConfig,
	) => Promise<Record<string, string>>,
	onDiscoveryCacheEvent?: (event: DiscoveryCacheEvent) => void,
) {
	const discoveryNegotiations = new Map<string, DiscoveryNegotiation>();
	const discoveryNegotiationInFlight = new Map<
		string,
		Promise<DiscoveryNegotiation>
	>();
	function emitDiscoveryCacheEvent(
		config: McpServerConfig,
		outcome: DiscoveryCacheEvent["outcome"],
		negotiation: DiscoveryNegotiation,
	): void {
		try {
			onDiscoveryCacheEvent?.({
				outcome,
				endpoint: discoveryEndpoint(config.url),
				modern: negotiation.modern,
				ttlMs: negotiation.ttlMs,
				...(negotiation.digest ? { digest: negotiation.digest } : {}),
			});
		} catch {
			// Observability must never break protocol negotiation.
		}
	}

	/**
	 * Detect whether this URL + resolved credential/header identity advertises
	 * the 2026-07-28 revision. The verdict and its extension metadata share one
	 * bounded cache entry. Transient failures get only a short negative TTL.
	 */
	async function negotiateModernProtocol(
		config: McpServerConfig,
		headers: Record<string, string>,
	): Promise<DiscoveryNegotiation> {
		const identity = await requestHeadersIdentity(headers);
		const cacheKey = `${config.url}\n${identity}`;
		const now = Date.now();
		const cached = discoveryNegotiations.get(cacheKey);
		if (cached && now < cached.expiresAt) {
			emitDiscoveryCacheEvent(config, "hit", cached);
			return cached;
		}
		if (cached) discoveryNegotiations.delete(cacheKey);

		const inFlight = discoveryNegotiationInFlight.get(cacheKey);
		if (inFlight) return inFlight;

		const probe = (async (): Promise<DiscoveryNegotiation> => {
			let modern = false;
			let completions = false;
			let extensions: Record<string, Record<string, unknown>> = {};
			let ttl = TRANSIENT_DISCOVERY_NEGOTIATION_TTL_MS;
			let digest: string | undefined;
			try {
				const res = await guardedMcpFetch(config.url, {
					method: "POST",
					headers: {
						...headers,
						"Accept-Encoding": "identity",
						"Content-Type": "application/json",
						Accept: "application/json, text/event-stream",
						[MCP_PROTOCOL_VERSION_HEADER]: MCP_MODERN_PROTOCOL_VERSION,
						[MCP_METHOD_HEADER]: "server/discover",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: crypto.randomUUID(),
						method: "server/discover",
						params: {
							_meta: {
								[PROTOCOL_VERSION_META_KEY]: MCP_MODERN_PROTOCOL_VERSION,
								[CLIENT_INFO_META_KEY]: MODERN_CLIENT_INFO,
								[CLIENT_CAPABILITIES_META_KEY]:
									statelessClientCapabilities(config),
							},
						},
					}),
				});
				if (res.ok) {
					ttl = DISCOVERY_NEGOTIATION_TTL_MS;
					const payload = parseMcpResponsePayload(
						await res.text(),
						"server/discover",
					);
					const result = payload.result as
						| {
								supportedVersions?: unknown;
								capabilities?: unknown;
								ttlMs?: unknown;
								cacheScope?: unknown;
						  }
						| undefined;
					if (result) digest = await discoveryDigest(result);
					if (
						result?.cacheScope === "private" &&
						typeof result.ttlMs === "number" &&
						Number.isInteger(result.ttlMs) &&
						result.ttlMs >= 0
					) {
						ttl = Math.min(result.ttlMs, MAX_DISCOVERY_NEGOTIATION_TTL_MS);
					}
					const versions = result?.supportedVersions;
					modern =
						Array.isArray(versions) &&
						versions.includes(MCP_MODERN_PROTOCOL_VERSION);
					const capabilities = isRecord(result?.capabilities)
						? result.capabilities
						: undefined;
					completions = Boolean(capabilities?.completions);
					extensions = normalizeDeclaredExtensions(capabilities?.extensions);
				} else if (
					res.status !== 408 &&
					res.status !== 425 &&
					res.status !== 429 &&
					res.status < 500
				) {
					// A stable unsupported/auth response is a bounded legacy verdict.
					ttl = DISCOVERY_NEGOTIATION_TTL_MS;
				}
			} catch (error) {
				// Never collapse SSRF/URL containment into a protocol-version error.
				if (
					error instanceof Error &&
					/(Blocked host|Invalid URL|Private|loopback|link-local)/i.test(
						error.message,
					)
				) {
					throw error;
				}
				// Transient discovery failures are cached only briefly.
			}
			const verdict = {
				modern,
				completions,
				extensions,
				ttlMs: ttl,
				...(digest ? { digest } : {}),
				expiresAt: Date.now() + ttl,
			};
			discoveryNegotiations.set(cacheKey, verdict);
			emitDiscoveryCacheEvent(config, "miss", verdict);
			return verdict;
		})();
		discoveryNegotiationInFlight.set(cacheKey, probe);
		try {
			return await probe;
		} finally {
			discoveryNegotiationInFlight.delete(cacheKey);
		}
	}

	return async function resolveStatelessRequestContext(
		config: McpServerConfig,
	): Promise<StatelessRequestContext> {
		const headers = await resolveRequestHeaders(config);
		const negotiation = await negotiateModernProtocol(config, headers);
		if (!negotiation.modern) {
			throw new Error(
				`Unsupported MCP server at ${config.url}: server/discover must advertise ${MCP_MODERN_PROTOCOL_VERSION}`,
			);
		}
		return {
			headers,
			negotiation,
		};
	};
}
