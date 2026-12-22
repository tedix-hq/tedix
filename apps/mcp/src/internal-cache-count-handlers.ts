import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { invalidateToolDefinitionsByScope } from "./aggregate-internal-tool-cache";
import { purgeAggregateSurfaceCaches } from "./aggregate-surface-cache-purge";
import { invalidateAihM2mClientScopeCache } from "./aih-m2m-client-cache";
import { SERVICE_CALLS_ONLY } from "./internal-route-errors";
import { contentFreeMcpException, createMcpLogger } from "./log";
import { invalidateOrgSkillDiscovery } from "./mcp/skill-discovery-cache";
import { purgeAppResolutionCacheKeys } from "./resolution-cache";
import { toolCallCountStub } from "./tool-call-counts";

const log = createMcpLogger("mcp.internal");
const UUID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PURGE_FAILED = { ok: false, error: "purge_failed" };

// Installation-wide usage reports are available only over service bindings.
export async function handleToolCounts(
	request: Request,
	env: CloudflareEnv,
): Promise<Response> {
	if (!isServiceBinding(request.headers))
		return Response.json(SERVICE_CALLS_ONLY, { status: 403 });
	const input = (await request.json().catch(() => null)) as {
		day?: unknown;
	} | null;
	if (!input || typeof input !== "object")
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	const { day } = input;
	if (
		typeof day !== "string" ||
		!/^\d{4}-\d{2}-\d{2}$/.test(day) ||
		!Number.isFinite(Date.parse(day)) ||
		new Date(day).toISOString().slice(0, 10) !== day
	)
		return Response.json({ error: "Invalid UTC day" }, { status: 400 });
	const report = await toolCallCountStub(env, day).fetch(
		"https://tool-counts.internal/tool-counts/report",
		{ method: "GET" },
	);
	if (!report.ok)
		return Response.json(
			{ error: "Tool count report unavailable" },
			{ status: report.status },
		);
	return Response.json({ day, ...((await report.json()) as object) });
}

export async function handleSkillDiscoveryInvalidation(
	request: Request,
	env: CloudflareEnv,
): Promise<Response> {
	if (!isServiceBinding(request.headers))
		return Response.json(SERVICE_CALLS_ONLY, { status: 403 });
	const body = (await request.json().catch(() => null)) as {
		organizationId?: unknown;
	} | null;
	if (!body || typeof body !== "object")
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	if (
		typeof body.organizationId !== "string" ||
		!body.organizationId ||
		body.organizationId.length > 200
	) {
		return Response.json({ error: "organizationId required" }, { status: 400 });
	}
	await invalidateOrgSkillDiscovery(env, body.organizationId);
	return Response.json({ ok: true });
}

// Internal scope cache invalidation after syncTediAihClientForAssignment.
export async function handleScopeCacheInvalidation(
	request: Request,
): Promise<Response> {
	if (!isServiceBinding(request.headers))
		return Response.json(SERVICE_CALLS_ONLY, { status: 403 });
	const body = (await request.json().catch(() => null)) as {
		mcpServerId?: unknown;
	} | null;
	if (!body || typeof body !== "object" || Array.isArray(body))
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	const { mcpServerId } = body;
	if (mcpServerId !== undefined && typeof mcpServerId !== "string")
		return Response.json({ error: "Invalid mcpServerId" }, { status: 400 });
	invalidateToolDefinitionsByScope();
	const cleared = invalidateAihM2mClientScopeCache(
		mcpServerId ? { mcpServerId } : undefined,
	);
	return Response.json({ ok: true, cleared });
}

// Purge the durable aggregate-surface cache after tool-schema-sync applies
// schema changes. Roll the global activation epoch before deleting snapshots
// so readers stop addressing old snapshots across cache layers.
export async function handleAggregateCachePurge(
	request: Request,
	env: CloudflareEnv,
): Promise<Response> {
	if (!isServiceBinding(request.headers)) {
		return new Response(JSON.stringify(SERVICE_CALLS_ONLY), {
			status: 403,
			headers: { "Content-Type": "application/json" },
		});
	}
	try {
		const { deleted, l2Deleted, localEntries, activationEpoch } =
			await purgeAggregateSurfaceCaches(env);
		log.info("Aggregate cache purged", {
			event: "internal.purge_aggregate_cache_completed",
			r2Deleted: deleted,
			localEntries,
			outcome: "ok",
		});
		return Response.json({
			ok: true,
			r2Deleted: deleted,
			l2Deleted,
			localEntries,
			activationEpoch,
		});
	} catch (error) {
		log.error("Aggregate cache purge failed", {
			event: "internal.purge_aggregate_cache_failed",
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
		return Response.json(PURGE_FAILED, { status: 500 });
	}
}

// Purge the app's cached `.well-known/*` documents after a discovery change.
export async function handleDiscoveryCachePurge(
	request: Request,
	env: CloudflareEnv,
	ctx: ExecutionContext,
): Promise<Response> {
	if (!isServiceBinding(request.headers)) {
		return new Response(JSON.stringify(SERVICE_CALLS_ONLY), {
			status: 403,
			headers: { "Content-Type": "application/json" },
		});
	}
	const body = (await request.json().catch(() => null)) as {
		appId?: unknown;
		appResolutionKeys?: unknown;
	} | null;
	const appResolutionKeys = body?.appResolutionKeys ?? [];
	if (
		typeof body?.appId !== "string" ||
		!UUID_PATTERN.test(body.appId) ||
		!Array.isArray(appResolutionKeys) ||
		!appResolutionKeys.every((key) => typeof key === "string")
	) {
		log.warn("Discovery cache purge rejected", {
			event: "internal.purge_discovery_cache_invalid",
			outcome: "invalid",
		});
		return Response.json(
			{
				ok: false,
				error: "appId must be a UUID and appResolutionKeys a string array",
			},
			{ status: 400 },
		);
	}
	try {
		const result = await ctx.cache?.purge({
			tags: [`app:${body.appId}`],
		});
		const resolution = await purgeAppResolutionCacheKeys(
			env,
			appResolutionKeys as string[],
		);
		if (result?.success === false) {
			log.error("Discovery cache purge failed", {
				event: "internal.purge_discovery_cache_failed",
				appId: body.appId,
				outcome: "unavailable",
			});
			return Response.json(
				{ ...PURGE_FAILED, discoveryPurged: false, ...resolution },
				{ status: 502 },
			);
		}
		return Response.json({
			ok: true,
			discoveryPurged: result?.success ?? false,
			...resolution,
		});
	} catch (error) {
		log.error("Discovery cache purge failed", {
			event: "internal.purge_discovery_cache_failed",
			appId: body.appId,
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
		return Response.json(PURGE_FAILED, { status: 500 });
	}
}
