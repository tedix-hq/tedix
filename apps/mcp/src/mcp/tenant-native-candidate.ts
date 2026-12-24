import { getInternalApiClient } from "@tedix/api-client/internal";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-namespaces";
import { resolveCodeModeInnerToolScopes } from "./codemode-auth";
import { resolveFreshExternalAgentAihAuthority } from "../external-agent-aih-authority";
import { resolveTenantPolicyOrganizationPresence } from "./tenant-policy-fallback";
import {
	tenantPolicyDescriptorDigest,
	tenantPolicyEffectiveToolDigest,
} from "./tenant-policy-digest";
import { prepareTenantNativePolicyMount } from "./tenant-policy-mount";
import type { AppTool, ServerContext } from "./server-context";

const NATIVE_MOUNT_TTL_MS = 10_000;
const NATIVE_MOUNT_MAX_ENTRIES = 100;
type NativeMount = Awaited<ReturnType<typeof prepareTenantNativePolicyMount>>;
const nativeMountCache = new Map<
	string,
	{ expiresAt: number; mount: NonNullable<NativeMount> }
>();

/**
 * The first lookup of a call may reuse a mount resolved in the last ten seconds
 * (the same lag a transport policy change already has). The full traversal
 * reloads the mounted tool from the database, which is what held the call up.
 * `revalidate` always resolves afresh before the tool runs, so a changed mount
 * refuses the call. Only a resolved mount is kept; a failure or null is not.
 */
async function prepareNativeMountCached(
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
	if (hit && hit.expiresAt > now) return hit.mount;
	const mount = await prepareTenantNativePolicyMount(input);
	const expiresAt = now + NATIVE_MOUNT_TTL_MS;
	if (mount && (nativeMountCache.get(key)?.expiresAt ?? 0) <= expiresAt) {
		nativeMountCache.delete(key);
		nativeMountCache.set(key, { expiresAt, mount });
		while (nativeMountCache.size > NATIVE_MOUNT_MAX_ENTRIES)
			nativeMountCache.delete(nativeMountCache.keys().next().value!);
	}
	return mount;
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
