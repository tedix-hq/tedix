import {
	appResolutionCacheKeys,
	type AppResolutionIdentity,
} from "./app-resolution-cache-keys";
import { withMcpServiceDeadline } from "./mcp-service-deadline";
import { publishMcpSubscriptionEvent } from "./mcp-subscription-events";
import { safeExceptionTopology } from "./safe-log-metadata";

export type McpListChangedMethod =
	| "notifications/tools/list_changed"
	| "notifications/prompts/list_changed"
	| "notifications/resources/list_changed";

/** Every changed app with the addresses it is resolved by. */
type McpSubscriptionTarget = {
	apps: ReadonlyArray<AppResolutionIdentity & { id: string }>;
	organizationId?: string | null;
};

async function invalidateMcpInventory(
	env: CloudflareEnv,
	target: McpSubscriptionTarget,
	aggregatePurged: boolean,
): Promise<boolean> {
	const service = env.MCP_SERVICE;
	if (!service) return false;
	const requests = [
		...target.apps.map(
			(app) =>
				new Request("https://mcp/__internal/purge-discovery-cache", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Service-Binding": "true",
					},
					body: JSON.stringify({
						appId: app.id,
						appResolutionKeys: appResolutionCacheKeys([app]),
					}),
				}),
		),
		...(aggregatePurged
			? []
			: [
					new Request("https://mcp/__internal/purge-aggregate-cache", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"X-Service-Binding": "true",
						},
						body: JSON.stringify({ reason: "inventory-list-changed" }),
					}),
				]),
	];
	try {
		for (const request of requests) {
			const accepted = await withMcpServiceDeadline(async (signal) => {
				const response = await service.fetch(new Request(request, { signal }));
				const result = (await response.json().catch(() => null)) as {
					ok?: boolean;
				} | null;
				return response.ok && result?.ok === true;
			});
			if (!accepted) return false;
		}
		return true;
	} catch (error) {
		console.warn("[MCP inventory cache] purge failed", {
			appIds: target.apps.map((app) => app.id),
			exception: safeExceptionTopology(error),
		});
		return false;
	}
}

/** Invalidate org discovery after a committed skill mutation; TTL bounds failed notifications. */
export async function invalidateMcpSkillDiscovery(
	env: CloudflareEnv,
	organizationId: string,
): Promise<void> {
	if (!env.MCP_SERVICE) return;
	try {
		await withMcpServiceDeadline(async (signal) => {
			const response = await env.MCP_SERVICE.fetch(
				new Request("https://mcp/__internal/invalidate-skill-discovery-cache", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Service-Binding": "true",
					},
					body: JSON.stringify({ organizationId }),
					signal,
				}),
			);
			if (!response.ok)
				throw new Error(
					`Skill discovery invalidation failed: ${response.status}`,
				);
			await response.body?.cancel();
		});
	} catch (error) {
		console.warn("[MCP skill discovery] invalidation unavailable", {
			exception: safeExceptionTopology(error),
		});
	}
}

/**
 * Best-effort invalidation for durable aggregate surfaces after an app's
 * aggregateApps configuration changes. The MCP Worker owns every cache layer;
 * API callers use this service-binding route instead of reaching into R2.
 */
export async function purgeMcpAggregateCache(
	env: CloudflareEnv,
	reason: string,
): Promise<void> {
	const service = env.MCP_SERVICE;
	if (!service) return;
	try {
		const { response, result } = await withMcpServiceDeadline(
			async (signal) => {
				const response = await service.fetch(
					new Request("https://mcp/__internal/purge-aggregate-cache", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"X-Service-Binding": "true",
						},
						body: JSON.stringify({ reason }),
						signal,
					}),
				);
				const result = (await response.json().catch(() => null)) as {
					ok?: boolean;
				} | null;
				return { response, result };
			},
		);
		if (!response.ok || result?.ok === false) {
			console.warn("[MCP aggregate cache] purge failed", {
				status: response.status,
				reason,
			});
		}
	} catch (error) {
		console.warn("[MCP aggregate cache] purge failed", {
			reason,
			exception: safeExceptionTopology(error),
		});
	}
}

/**
 * Publish a batch of list_changed notifications for one inventory mutation.
 * Same no-op-when-binding-absent contract as publishMcpSubscriptionEvent.
 * Pass `aggregatePurged` when the caller already purged the aggregate cache for
 * this change: a second purge discards every tool list rebuilt since the first.
 */
export async function publishMcpListChangedEvents(
	env: CloudflareEnv,
	target: McpSubscriptionTarget,
	methods: readonly McpListChangedMethod[],
	{ aggregatePurged = false }: { aggregatePurged?: boolean } = {},
): Promise<void> {
	if (target.apps.length === 0) return;
	if (!(await invalidateMcpInventory(env, target, aggregatePurged))) return;
	const appIds = target.apps.map((app) => app.id);
	for (const method of methods) {
		await publishMcpSubscriptionEvent(env, {
			appIds,
			organizationId: target.organizationId,
			method,
		});
	}
}

/**
 * Fire-and-forget variant of publishMcpListChangedEvents for request-path
 * mutation seams.
 */
export function publishMcpListChangedEventsSoon(
	waitUntil: ((promise: Promise<unknown>) => void) | undefined,
	env: CloudflareEnv,
	target: McpSubscriptionTarget,
	methods: readonly McpListChangedMethod[],
): void {
	const promise = publishMcpListChangedEvents(env, target, methods);
	if (waitUntil) waitUntil(promise);
}
