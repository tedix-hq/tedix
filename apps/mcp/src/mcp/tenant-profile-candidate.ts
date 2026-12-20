import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import {
	humanReservedActionClasses,
	isPlatformCriticalActionType,
} from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { ToolActionTypeSchema } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { getApiClient } from "../lib/api-client";
import { resolveMultiOrgToolTarget } from "./multi-org-tool-target";
import { resolveToolRiskPolicy } from "./tool-risk-policy";
import {
	tenantPolicyDescriptorDigest,
	tenantPolicyEffectiveToolDigest,
} from "./tenant-policy-digest";
import { prepareTenantIdentityProfileMount } from "./tenant-policy-mount";
import { resolveMachineCandidate } from "./tenant-profile-candidate-helpers";
import type { AppTool, ServerContext } from "./server-context";

export {
	resolveMachineCandidate,
	tenantProfileDiscoveryPotential,
} from "./tenant-profile-candidate-helpers";

export function tenantProfileCandidateIsBounded(
	candidate: NonNullable<
		Awaited<ReturnType<typeof resolveTenantProfileCandidate>>
	>,
	tool: AppTool,
): boolean {
	const action = ToolActionTypeSchema.safeParse(tool.actionType);
	const risk = resolveToolRiskPolicy(tool)?.riskTier;
	return (
		candidate.effect.riskTier === "bounded_write" &&
		candidate.effect.blastRadius === "single_resource" &&
		risk !== "high_impact_write" &&
		risk !== "external_side_effect" &&
		!(action.success && isPlatformCriticalActionType(action.data)) &&
		humanReservedActionClasses(
			`${tool.toolId} ${tool.config?.mcpToolName ?? ""} ${tool.config?.endpoint ?? ""}`,
		).length === 0
	);
}

/** Find a request-bound candidate; the returned probe must run before a write. */
export async function resolveTenantProfileCandidate(
	agent: ServerContext,
	tool: AppTool,
	args: Record<string, unknown>,
) {
	try {
		const caller = agent.callerIdentity;
		if (tool.config?.transport !== "mcp") return null;
		if (caller?.authType === "external_agent")
			return await resolveMachineCandidate(agent, tool, args);
		if (
			caller?.authType !== "oauth" ||
			!caller.userId ||
			!hasScope(caller.scopes ?? [], "connections.execute")
		)
			return null;
		const target = resolveMultiOrgToolTarget(agent, tool);
		if (!target) return null;
		const client = getApiClient({
			serviceFetch: agent.env.API_SERVICE,
			orgId: target.organizationId,
		});
		const gateway = await client.apps.getBySlugWithTools({
			slug: target.gatewaySlug,
			toolIds: [tool.toolId],
		});
		if (!gateway.app || gateway.app.organizationId !== target.organizationId)
			return null;
		const input = {
			organizationId: target.organizationId,
			rootAppId: gateway.app.id,
			mountedToolId: tool.toolId,
			actorUserId: caller.userId,
			args: JSON.parse(JSON.stringify(args)),
		};
		const argsDigest = await tenantPolicyDescriptorDigest(input.args);
		const snapshot = async () => {
			if ((await tenantPolicyDescriptorDigest(args)) !== argsDigest)
				return null;
			const { candidate } =
				await client.mcpGovernance.resolveTenantPolicyCandidate(input);
			if (!candidate || candidate.descriptor.actorUserId !== caller.userId)
				return null;
			const loaded = await client.mcpGovernance.resolveProviderIdentityProfile({
				organizationId: target.organizationId,
				id: candidate.descriptor.profileId,
			});
			const profile = loaded.profile;
			if (
				!profile ||
				profile.profileDigest !== candidate.descriptor.profileDigest
			)
				return null;
			const mountInput = {
				organizationId: target.organizationId,
				rootAppId: gateway.app!.id,
				mountedToolId: tool.toolId,
				env: agent.env,
				ctx: agent.ctx,
				requestTedis: {
					rootAppId: agent.appId,
					entries: agent.defaultCallableTedis ?? [],
				},
			};
			const [fresh, freshProbe] = await Promise.all([
				prepareTenantIdentityProfileMount(mountInput),
				prepareTenantIdentityProfileMount({
					...mountInput,
					rootAppId: profile.probeMount.rootAppId,
					mountedToolId: profile.probeMount.mountedToolId,
				}),
			]);
			if (
				!fresh ||
				!freshProbe ||
				fresh.descriptorDigest !==
					(await tenantPolicyDescriptorDigest(candidate.descriptor.mount)) ||
				freshProbe.descriptorDigest !==
					(await tenantPolicyDescriptorDigest(profile.probeMount)) ||
				(await tenantPolicyEffectiveToolDigest(tool)) !==
					candidate.descriptor.mount.effectiveToolDigest ||
				tool.id !== candidate.descriptor.mount.sourceToolRowId
			)
				return null;
			return { candidate, profile };
		};
		const current = await snapshot();
		if (!current) return null;
		if (!current.candidate.effect && !current.candidate.defaultAsk) return null;
		return {
			...current.candidate,
			effect: current.candidate.effect ?? {
				disposition: "ask" as const,
				riskTier: "high_impact_write" as const,
				blastRadius: "external_system" as const,
			},
			probe: {
				profile: current.profile.profile,
				binding: JSON.stringify([
					target.organizationId,
					current.profile.id,
					current.profile.profileDigest,
					caller.userId,
				]),
				expectedDigest: current.candidate.descriptor.accountRevisionDigest,
				revalidate: async () => {
					const next = await snapshot();
					return (
						!!next &&
						next.candidate.revisionId === current.candidate.revisionId &&
						next.candidate.ruleDigest === current.candidate.ruleDigest &&
						next.candidate.descriptorDigest ===
							current.candidate.descriptorDigest
					);
				},
			},
		};
	} catch {
		return null;
	}
}
