import {
	appResolutionCacheKeys,
	type AppResolutionIdentity,
} from "../../lib/app-resolution-cache-keys";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import type { BaseContext } from "../orpc";

/**
 * Best-effort: purge apps/mcp's Workers Cache entries for this app's
 * `.well-known/*` discovery documents (see apps/mcp/src/well-known.ts, which
 * stamps `Cache-Tag: app:{id}` on the two cacheable responses) so an
 * mcpConfig change is visible immediately rather than waiting out the TTL.
 * Failure is non-fatal — the TTL/stale-while-revalidate backstop covers it.
 */
export async function purgeMcpDiscoveryCache(
	env: BaseContext["env"],
	appId: string,
	apps: AppResolutionIdentity[],
) {
	if (!env.MCP_SERVICE) return;
	try {
		const response = await env.MCP_SERVICE.fetch(
			new Request("https://internal/__internal/purge-discovery-cache", {
				method: "POST",
				signal: AbortSignal.timeout(5000),
				headers: {
					"Content-Type": "application/json",
					"X-Service-Binding": "true",
				},
				body: JSON.stringify({
					appId,
					appResolutionKeys: appResolutionCacheKeys(apps),
				}),
			}),
		);
		if (!response.ok) {
			console.error("[purgeMcpDiscoveryCache] purge failed (non-fatal)", {
				appId,
				status: response.status,
			});
		}
	} catch (err) {
		console.error("[purgeMcpDiscoveryCache] purge failed (non-fatal)", {
			appId,
			exception: safeExceptionTopology(err),
		});
	}
}
