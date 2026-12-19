import {
	OsDerivedAccessEnvelopeSchema,
	type OsDerivedAccessEnvelope,
	OsDerivedResourceAccessSchema,
} from "@tedix/api-contract/schemas/os-collaboration";
import type { PersonalResourceDelegationRow } from "@tedix/db/schema/personal-resource-delegations";

export function samePersonalSource(
	source: ReturnType<typeof OsDerivedResourceAccessSchema.parse>,
	row: PersonalResourceDelegationRow,
): boolean {
	return (
		source.connectionScope === "user" &&
		source.personalOwnerUserId === row.ownerUserId &&
		source.connectionInstanceId === row.connectionInstanceId &&
		source.delegationId === row.id &&
		source.workspaceId === row.workspaceId &&
		source.workspaceResourceId === row.resourceId &&
		source.providerId === row.providerId &&
		source.resourceType === row.resourceType &&
		source.providerResourceId === row.providerResourceId &&
		source.requiredScopes.length === row.requiredScopes.length &&
		source.requiredScopes.every((scope) =>
			row.requiredScopes.includes(scope),
		) &&
		source.operations.every((operation) =>
			row.operations.includes(operation),
		) &&
		Boolean(source.toolIds?.length) &&
		source.toolIds!.every((toolId) => row.toolIds.includes(toolId))
	);
}
export function personalDelegationSource(row: PersonalResourceDelegationRow) {
	return OsDerivedResourceAccessSchema.parse({
		workspaceResourceId: row.resourceId,
		workspaceId: row.workspaceId,
		providerId: row.providerId,
		resourceType: row.resourceType,
		providerResourceId: row.providerResourceId,
		connectionScope: "user",
		personalOwnerUserId: row.ownerUserId,
		connectionInstanceId: row.connectionInstanceId,
		delegationId: row.id,
		requiredScopes: row.requiredScopes,
		operations: row.operations,
		toolIds: row.toolIds,
	});
}

/** Scheduled runs carry the owner's active consents exactly as a manual run admits them. */
export function scheduledPersonalResourceEnvelope(
	rows: PersonalResourceDelegationRow[],
): OsDerivedAccessEnvelope | undefined {
	if (!rows.length) return undefined;
	// Rows are newest first; keep one grant per resource so a re-granted
	// resource is not admitted twice.
	const seen = new Set<string>();
	return OsDerivedAccessEnvelopeSchema.parse({
		version: 1,
		sources: rows
			.filter((row) => !seen.has(row.resourceId) && seen.add(row.resourceId))
			.map(personalDelegationSource),
	});
}
