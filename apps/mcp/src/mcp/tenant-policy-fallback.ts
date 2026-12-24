import { getApiClient } from "../lib/api-client";
import { shouldExposeHomeSurface } from "./home-surface";
import { resolveMultiOrgToolTarget } from "./multi-org-tool-target";
import type { AppTool, ServerContext } from "./server-context";
import { tenantPolicyEffectiveToolDigest } from "./tenant-policy-digest";
import { resolvePolicyMountPath } from "./tenant-policy-mount-resolution";

export function resolveTenantPolicyOrganizationPresence(
	agent: ServerContext,
	organizationId: string,
) {
	const caller = agent.callerIdentity;
	if (
		caller?.authType === "external_agent" &&
		caller.organizationId === organizationId &&
		caller.tenantPolicyFenced !== undefined
	)
		return Promise.resolve({ fenced: caller.tenantPolicyFenced });
	return getApiClient({
		serviceFetch: agent.env.API_SERVICE,
		orgId: organizationId,
	}).mcpGovernance.resolveTenantPolicyOrganizationPresence({ organizationId });
}

/** Missing or invalid rules cannot fall through to older autonomy grants. */
export async function tenantMachinePolicyFallbackBlocked(
	agent: ServerContext,
	tool: AppTool,
): Promise<boolean> {
	const caller = agent.callerIdentity;
	const { buildHomeSurfaceTools } = await import("./home-surface-tools");
	const homeTools = buildHomeSurfaceTools();
	const generatedHomeId = homeTools.some((home) => home.id === tool.id);
	const generatedAggregateTedi =
		tool.meta?.source === "aggregateTedis" && tool.id.startsWith("tedi:");
	if (
		(caller?.authType !== "external_agent" &&
			caller?.authType !== "oauth" &&
			!(
				caller?.authType === "service" &&
				caller.kernel === true &&
				caller.userId
			)) ||
		(tool.config?.transport !== "mcp" &&
			tool.config?.transport !== "rpc" &&
			!generatedHomeId)
	)
		return false;
	if (caller.authType !== "external_agent" && tool.config?.transport !== "mcp")
		return false;
	if (!agent.appId || !tool.id) return true;
	try {
		const selected =
			caller.authType === "oauth"
				? resolveMultiOrgToolTarget(agent, tool)
				: null;
		const organizationId = selected?.organizationId ?? caller.organizationId;
		if (!organizationId) return true;
		const client = getApiClient({
			serviceFetch: agent.env.API_SERVICE,
			orgId: organizationId,
		});
		// Without any recorded policy no rule can apply, so an ordinary stored tool
		// needs no fresh (uncached) mount traversal. Generated tools still verify
		// their canonical definitions below.
		if (!generatedHomeId && !generatedAggregateTedi) {
			const { fenced } = await resolveTenantPolicyOrganizationPresence(
				agent,
				organizationId,
			);
			if (!fenced) return false;
		}
		const selectedGateway = selected
			? await client.apps.getBySlugWithTools({
					slug: selected.gatewaySlug,
					toolIds: [tool.toolId],
				})
			: null;
		if (
			selected &&
			(!selectedGateway?.app ||
				selectedGateway.app.organizationId !== organizationId)
		)
			return true;
		const rootAppId = selectedGateway?.app?.id ?? agent.appId;
		const path = await resolvePolicyMountPath({
			organizationId,
			rootAppId,
			mountedToolId: tool.toolId,
			env: agent.env,
			ctx: agent.ctx,
			requestTedis: {
				rootAppId: agent.appId,
				entries: agent.defaultCallableTedis ?? [],
			},
		});
		if (path && path.tool.id !== tool.id) return true;
		if (generatedHomeId && path?.sourceKind !== "home-surface") return true;
		if (generatedAggregateTedi && path?.sourceKind !== "aggregate-tedi")
			return true;
		// No rule can be prepared for another organization's app, so only a
		// fence recorded on this exact mount can still apply.
		if (path?.sourceKind === "foreign-source") {
			const { fenced } = await client.mcpGovernance.resolveTenantPolicyPresence(
				{
					organizationId,
					rootAppId,
					mountedToolId: tool.toolId,
					sourceAppId: path.sourceAppId,
					sourceToolRowId: tool.id,
					sourceToolId: tool.toolId,
				},
			);
			return fenced;
		}
		let sourceAppId = path?.sourceAppId;
		let sourceToolId = path?.sourceToolId;
		if (
			(path?.sourceKind === "home-surface" ||
				path?.sourceKind === "aggregate-tedi") &&
			(await tenantPolicyEffectiveToolDigest(path.tool)) !==
				(await tenantPolicyEffectiveToolDigest(tool))
		)
			return true;
		if (!sourceAppId) {
			const source = await client.apps.getPolicyMountMetadata({
				appId: rootAppId,
			});
			if (generatedAggregateTedi) return true;
			// A rejected or revoked generated mount must not become a stored-row fallback.
			if (
				source.app &&
				shouldExposeHomeSurface({
					appSlug: source.app.slug,
					metadata: source.app.metadata,
				}) &&
				homeTools.some((home) => home.toolId === tool.toolId)
			)
				return true;
			const row = source.tools.find(
				(item) => item.id === tool.id && item.toolId === tool.toolId,
			);
			if (!source.app || source.app.organizationId !== organizationId || !row)
				return true;
			sourceAppId = rootAppId;
			sourceToolId = row.toolId;
		}
		if (!sourceToolId) return true;
		const input = {
			organizationId,
			sourceAppId,
			sourceToolRowId: tool.id,
			sourceToolId,
		};
		const [exact, any] = await Promise.all([
			client.mcpGovernance.resolveTenantPolicyPresence({
				...input,
				rootAppId,
				mountedToolId: tool.toolId,
			}),
			client.mcpGovernance.resolveTenantPolicyPresence(input),
		]);
		return exact.fenced || any.fenced;
	} catch {
		return true;
	}
}
