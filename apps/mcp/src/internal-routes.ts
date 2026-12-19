import { invalidateToolDefinitionsByScope } from "./aggregate-internal-tool-cache";
import { invalidateOrgSkillDiscovery } from "./mcp/skill-discovery-cache";
import { toolCallCountStub } from "./tool-call-counts";
import { purgeAggregateSurfaceCaches } from "./aggregate-surface-cache-purge";
import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { invalidateAihM2mClientScopeCache } from "./aih-m2m-client-cache";
import { deliverDueEventWebhooks } from "./event-webhooks";
import { settleFlowWatchTask } from "./mcp/flow-watch-task";
import { purgeAppResolutionCacheKeys } from "./resolution-cache";
import { contentFreeMcpException, createMcpLogger } from "./log";

const log = createMcpLogger("mcp.internal");
const UUID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PURGE_FAILED = { ok: false, error: "purge_failed" };

const SERVICE_CALLS_ONLY = {
	error: "forbidden",
	message: "This internal route accepts only Tedix service calls.",
};
const IDENTITY_PROOF_UNAVAILABLE = {
	error: "identity_proof_unavailable",
	message: "Identity proof unavailable",
};

export async function handleInternalRoutes(
	request: Request,
	url: URL,
	env: CloudflareEnv,
	ctx: ExecutionContext,
): Promise<Response | undefined> {
	if (
		request.method === "POST" &&
		url.pathname === "/_internal/tenant-tool-policy/probe-machine"
	) {
		if (!isServiceBinding(request.headers))
			return Response.json(SERVICE_CALLS_ONLY, { status: 403 });
		try {
			const body = (await request.json().catch(() => null)) as Record<
				string,
				unknown
			> | null;
			if (
				typeof body?.organizationId !== "string" ||
				!body.organizationId ||
				typeof body.receiptId !== "string" ||
				!body.receiptId ||
				!body.exampleArgs ||
				typeof body.exampleArgs !== "object" ||
				Array.isArray(body.exampleArgs)
			)
				return Response.json(
					{ error: "Invalid probe request" },
					{ status: 400 },
				);
			const { redeemAndPrepareMachineProviderProof } =
				await import("./mcp/tenant-machine-probe");
			const result = await redeemAndPrepareMachineProviderProof({
				organizationId: body.organizationId,
				receiptId: body.receiptId,
				exampleArgs: body.exampleArgs as Record<string, unknown>,
				env,
			});
			return Response.json(result);
		} catch {
			return Response.json(IDENTITY_PROOF_UNAVAILABLE, { status: 503 });
		}
	}

	if (
		request.method === "POST" &&
		url.pathname === "/_internal/tenant-tool-policy/probe-profile"
	) {
		if (!isServiceBinding(request.headers))
			return Response.json(SERVICE_CALLS_ONLY, { status: 403 });
		try {
			const body = (await request.json().catch(() => null)) as Record<
				string,
				unknown
			> | null;
			if (
				typeof body?.organizationId !== "string" ||
				!body.organizationId ||
				typeof body.receiptId !== "string" ||
				!body.receiptId ||
				!body.exampleArgs ||
				typeof body.exampleArgs !== "object" ||
				Array.isArray(body.exampleArgs)
			)
				return Response.json(
					{ error: "Invalid probe request" },
					{ status: 400 },
				);
			const { probeReviewedProviderIdentity } =
				await import("./mcp/tenant-profile-probe");
			let credentialSummary:
				| { scope: "user" | "tenant"; connectionInstanceId?: string }
				| undefined;
			const digest = await probeReviewedProviderIdentity({
				onCredentialSummary: (summary) => {
					credentialSummary = summary;
				},
				organizationId: body.organizationId,
				receiptId: body.receiptId,
				exampleArgs: body.exampleArgs as Record<string, unknown>,
				env,
				ctx,
			});
			return digest
				? Response.json({
						accountRevisionDigest: digest,
						...(credentialSummary ? { credentialSummary } : {}),
					})
				: Response.json(IDENTITY_PROOF_UNAVAILABLE, { status: 403 });
		} catch {
			return Response.json(IDENTITY_PROOF_UNAVAILABLE, { status: 503 });
		}
	}

	// An owner-facing API asks the internal gateway to resolve a fresh mount.
	// The descriptor is evidence for a policy revision, never an approval itself.
	if (
		request.method === "POST" &&
		(url.pathname === "/_internal/tenant-tool-policy/prepare" ||
			url.pathname === "/_internal/tenant-tool-policy/prepare-profile" ||
			url.pathname === "/_internal/tenant-tool-policy/prepare-native")
	) {
		if (!isServiceBinding(request.headers))
			return Response.json(SERVICE_CALLS_ONLY, { status: 403 });
		try {
			const body = (await request.json().catch(() => null)) as Record<
				string,
				unknown
			> | null;
			if (
				typeof body?.organizationId !== "string" ||
				!body.organizationId ||
				typeof body.rootAppId !== "string" ||
				!body.rootAppId ||
				typeof body.mountedToolId !== "string" ||
				!body.mountedToolId
			)
				return Response.json(
					{ error: "Invalid mount selection" },
					{ status: 400 },
				);
			const {
				prepareTenantPolicyMount,
				prepareTenantIdentityProfileMount,
				prepareTenantNativePolicyMount,
			} = await import("./mcp/tenant-policy-mount");
			const prepare = url.pathname.endsWith("/prepare-native")
				? prepareTenantNativePolicyMount
				: url.pathname.endsWith("/prepare-profile")
					? prepareTenantIdentityProfileMount
					: prepareTenantPolicyMount;
			const result = await prepare({
				organizationId: body.organizationId,
				rootAppId: body.rootAppId,
				mountedToolId: body.mountedToolId,
				env,
				ctx,
			});
			return result
				? Response.json(result)
				: Response.json({ error: "Mount cannot be verified" }, { status: 404 });
		} catch {
			return Response.json(
				{ error: "Mount verification unavailable" },
				{ status: 503 },
			);
		}
	}

	// Installation-wide usage reports are available only over service bindings.
	if (request.method === "POST" && url.pathname === "/__internal/tool-counts") {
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

	if (
		request.method === "POST" &&
		url.pathname === "/__internal/invalidate-skill-discovery-cache"
	) {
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
			return Response.json(
				{ error: "organizationId required" },
				{ status: 400 },
			);
		}
		await invalidateOrgSkillDiscovery(env, body.organizationId);
		return Response.json({ ok: true });
	}

	// Internal scope cache invalidation after syncTediAihClientForAssignment.
	if (
		request.method === "POST" &&
		url.pathname === "/__internal/invalidate-scope-cache"
	) {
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

	// Internal service-binding-only route: best-effort Workers Cache purge for
	// an app's `.well-known/*` discovery documents (see well-known.ts, which
	// stamps `Cache-Tag: app:{id}` on the two cacheable responses). Called by
	// apps/api after a mutation that can change discovery content: mcpConfig
	// (updateAppProcedure / updateByIdOrSlugProcedure) or the OpenAI challenge
	// token, once an endpoint writes that field.
	// Purge the durable aggregate-surface cache (L3/R2 globally, L1 for this
	// isolate). Called by the tool-schema-sync workflow after it applies
	// schema changes, because these layers otherwise have no invalidation
	// (see `docs/engineering/mcp/runtime.md`). Purge rolls the
	// global activation epoch before deleting snapshots; every aggregate
	// request reads that marker before addressing L1/L2 so notifications
	// never outrun it.
	if (
		request.method === "POST" &&
		url.pathname === "/__internal/purge-aggregate-cache"
	) {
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
	if (
		request.method === "POST" &&
		url.pathname === "/__internal/purge-discovery-cache"
	) {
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

	// skill-runtime reports a flow.watch run's terminal state here.
	if (
		request.method === "POST" &&
		url.pathname === "/__internal/flow-watch/finished"
	) {
		if (!isServiceBinding(request.headers))
			return Response.json(SERVICE_CALLS_ONLY, { status: 403 });
		const body = await request.json().catch(() => null);
		return Response.json({
			ok: true,
			settled: await settleFlowWatchTask(env, body),
		});
	}

	// The API's two-minute cron drives SEP-3415 webhook delivery here.
	if (
		request.method === "POST" &&
		url.pathname === "/__internal/events/deliver"
	) {
		if (!isServiceBinding(request.headers))
			return Response.json(SERVICE_CALLS_ONLY, { status: 403 });
		return Response.json({
			ok: true,
			...(await deliverDueEventWebhooks(env)),
		});
	}
	return undefined;
}
