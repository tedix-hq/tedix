import { getInternalApiClient } from "@tedix/api-client/internal";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-namespaces";
import { resolveCodeModeInnerToolScopes } from "./codemode-auth";
import { resolveFreshExternalAgentAihAuthority } from "../external-agent-aih-authority";
import { getApiClient } from "../lib/api-client";
import { resolveMultiOrgToolTarget } from "./multi-org-tool-target";
import {
	tenantPolicyDescriptorDigest,
	tenantPolicyEffectiveToolDigest,
} from "./tenant-policy-digest";
import { resolvePolicyMountPath } from "./tenant-policy-mount-resolution";
import { prepareTenantNativePolicyMount } from "./tenant-policy-mount";
import type { AppTool, ServerContext } from "./server-context";
import { shouldExposeHomeSurface } from "./home-surface";

function resolveTenantPolicyOrganizationPresence(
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

const NATIVE_MOUNT_TTL_MS = 10_000;
const NATIVE_MOUNT_MAX_ENTRIES = 100;
type NativeMount = Awaited<ReturnType<typeof prepareTenantNativePolicyMount>>;
const nativeMountCache = new Map<
	string,
	{ expiresAt: number; pending: Promise<NativeMount> }
>();

/**
 * The first lookup of a call may reuse a mount resolved in the last ten seconds
 * (the same lag a transport policy change already has). The full traversal
 * reloads the mounted tool from the database, which is what held the call up.
 * `revalidate` always resolves afresh before the tool runs, so a changed mount
 * refuses the call. Only a resolved mount is kept; a failure or null is not.
 */
function prepareNativeMountCached(
	input: Parameters<typeof prepareTenantNativePolicyMount>[0],
): Promise<NativeMount> {
	const entries = (input.requestTedis?.entries ?? [])
		.map(
			(entry) => `${entry.slug}:${entry.tediId ?? ""}:${entry.surface ?? ""}`,
		)
		.sort()
		.join(",");
	const key = [
		input.organizationId,
		input.rootAppId,
		input.mountedToolId,
		entries,
	].join("|");
	const now = Date.now();
	const hit = nativeMountCache.get(key);
	if (hit && hit.expiresAt > now) return hit.pending;
	const pending = prepareTenantNativePolicyMount(input).then(
		(mount) => {
			if (!mount && nativeMountCache.get(key)?.pending === pending)
				nativeMountCache.delete(key);
			return mount;
		},
		(error: unknown) => {
			if (nativeMountCache.get(key)?.pending === pending)
				nativeMountCache.delete(key);
			throw error;
		},
	);
	nativeMountCache.delete(key);
	nativeMountCache.set(key, { expiresAt: now + NATIVE_MOUNT_TTL_MS, pending });
	while (nativeMountCache.size > NATIVE_MOUNT_MAX_ENTRIES)
		nativeMountCache.delete(nativeMountCache.keys().next().value!);
	return pending;
}

/** A native rule never grants scopes; it only supplies an approval decision. */
export async function resolveNativePolicyCandidate(
	agent: ServerContext,
	tool: AppTool,
	args: Record<string, unknown>,
) {
	const caller = agent.callerIdentity;
	if (
		tool.config?.transport !== "rpc" ||
		caller?.authType !== "external_agent" ||
		!caller.organizationId ||
		!caller.externalAgentPrincipalId ||
		!caller.externalAgentSessionId ||
		!caller.externalAgentClientRecordId ||
		!caller.clientId ||
		!caller.externalAgentMcpServerId
	)
		return null;
	const identity = {
		organizationId: caller.organizationId,
		principalId: caller.externalAgentPrincipalId,
		sessionId: caller.externalAgentSessionId,
		clientRecordId: caller.externalAgentClientRecordId,
		clientId: caller.clientId,
		mcpServerId: caller.externalAgentMcpServerId,
	};
	const mountInput = {
		organizationId: identity.organizationId,
		rootAppId: agent.appId,
		mountedToolId: tool.toolId,
		env: agent.env,
		ctx: agent.ctx,
		requestTedis: {
			rootAppId: agent.appId,
			entries: agent.defaultCallableTedis ?? [],
		},
	};
	// A native rule is a recorded policy, so without any policy fence in the
	// organization no candidate can exist and the fresh mount traversal (a full
	// tool reload from the database on every call) is skipped. A failed presence
	// read throws to the caller, which treats it as no candidate; the legacy
	// fallback gate then runs its own presence read and blocks on failure.
	const { fenced } = await resolveTenantPolicyOrganizationPresence(
		agent,
		identity.organizationId,
	);
	if (!fenced) return null;
	const inputArgs = JSON.parse(JSON.stringify(args));
	const argsDigest = await tenantPolicyDescriptorDigest(inputArgs);
	const snapshot = async (fresh: boolean) => {
		if ((await tenantPolicyDescriptorDigest(args)) !== argsDigest) return null;
		const [authority, mount] = await Promise.all([
			resolveFreshExternalAgentAihAuthority(agent.env, identity, { fresh }),
			fresh
				? prepareTenantNativePolicyMount(mountInput)
				: prepareNativeMountCached(mountInput),
		]);
		if (
			!authority ||
			!mount ||
			mount.descriptor.sourceToolRowId !== tool.id ||
			mount.descriptor.effectiveToolDigest !==
				(await tenantPolicyEffectiveToolDigest(tool))
		)
			return null;
		const requiredScopes = resolveCodeModeInnerToolScopes(
			tool,
			resolveMcpToolNamespace(
				tool,
				agent.appMetadata?.mcpConfig?.codeModeNamespaces as
					| Record<string, string>
					| undefined,
			),
			agent.appMetadata?.mcpConfig as Record<string, unknown> | undefined,
			{ arguments: inputArgs },
		);
		if (!requiredScopes.every((scope) => hasScope(authority.scopes, scope)))
			return null;
		const client = getInternalApiClient(
			{ API_SERVICE: agent.env.API_SERVICE },
			{
				organizationId: identity.organizationId,
				externalAgent: {
					principalId: identity.principalId,
					sessionId: identity.sessionId,
					clientRecordId: identity.clientRecordId,
				},
				scopes: authority.scopes,
			},
		);
		const { candidate } =
			await client.mcpGovernance.resolveNativeRpcPolicyCandidate({
				organizationId: identity.organizationId,
				rootAppId: agent.appId,
				sourceAppId: mount.descriptor.sourceAppId,
				sourceToolRowId: tool.id,
				args: inputArgs,
			});
		if (
			!candidate ||
			(await tenantPolicyDescriptorDigest(candidate.descriptor.mount)) !==
				mount.descriptorDigest ||
			candidate.descriptor.subject.principalId !== identity.principalId ||
			candidate.descriptor.subject.mcpServerId !== identity.mcpServerId
		)
			return null;
		const subject = candidate.descriptor.subject;
		if (
			subject.scope === "session" &&
			(subject.sessionId !== identity.sessionId ||
				subject.clientRecordId !== identity.clientRecordId ||
				subject.clientId !== identity.clientId)
		)
			return null;
		return candidate;
	};
	const candidate = await snapshot(false);
	if (!candidate || (!candidate.effect && !candidate.defaultAsk)) return null;
	return {
		...candidate,
		effect: candidate.effect ?? {
			disposition: "ask" as const,
			riskTier: "high_impact_write" as const,
			blastRadius: "external_system" as const,
		},
		revalidate: async () => {
			const next = await snapshot(true);
			return (
				!!next &&
				next.revisionId === candidate.revisionId &&
				next.ruleDigest === candidate.ruleDigest &&
				next.descriptorDigest === candidate.descriptorDigest
			);
		},
	};
}
