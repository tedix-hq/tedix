import type { createExternalAgentPrincipal } from "@tedix/db/queries/external-agent-identity/principals";
import { toJsonRecord } from "@tedix/db/utils/json";

type PrincipalCreatePayload = Parameters<
	typeof createExternalAgentPrincipal
>[1];

export function principalCreatePayload(
	organizationId: string,
	actor: { type: string; id: string },
	input: {
		key: string;
		displayName: string;
		metadata?: Record<string, unknown>;
	},
	binding: Pick<
		PrincipalCreatePayload,
		"credentialBindingType" | "credentialBindingId" | "metadata"
	>,
): PrincipalCreatePayload {
	const metadata =
		input.metadata === undefined ? undefined : toJsonRecord(input.metadata);
	return {
		id: crypto.randomUUID(),
		organizationId,
		key: input.key,
		displayName: input.displayName,
		credentialBindingType: binding.credentialBindingType,
		credentialBindingId: binding.credentialBindingId,
		createdByType: actor.type === "api_key" ? "api_key" : "user",
		createdById: actor.id,
		metadata: binding.metadata
			? { ...metadata, ...binding.metadata }
			: metadata,
		createdAt: new Date().toISOString(),
	};
}

/** The AIH client an `aih_m2m` principal was bound to at bootstrap. */
export function m2mBinding(principal: {
	credentialBindingType: string;
	credentialBindingId: string;
	metadata: Record<string, unknown>;
}): { clientRecordId: string; clientId: string; mcpServerId: string } | null {
	if (principal.credentialBindingType !== "aih_m2m") return null;
	const clientId = principal.metadata.aihClientId;
	const mcpServerId = principal.metadata.aihMcpServerId;
	if (typeof clientId !== "string" || typeof mcpServerId !== "string")
		return null;
	return {
		clientRecordId: principal.credentialBindingId,
		clientId,
		mcpServerId,
	};
}
