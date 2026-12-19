import type { VerifySignedHumanMcpGrantInput } from "@tedix/api-contract/schemas/mcp-grant";
import type { getMcpConsentVerificationState } from "@tedix/db/queries/mcp-consent/verification";

export type GrantSnapshot = NonNullable<
	Awaited<ReturnType<typeof getMcpConsentVerificationState>>
>;

/**
 * How long a snapshot that allowed a grant may stand in for a primary read
 * that cannot answer. A stalled D1 minute used to refuse every Connect call.
 */
export const LAST_GRANT_SNAPSHOT_MAX_AGE_MS = 5 * 60_000;
const LAST_GRANT_SNAPSHOT_MAX_ENTRIES = 1_000;
export const lastGrantSnapshots = new Map<
	string,
	{ snapshot: GrantSnapshot; narrowed: boolean; at: number }
>();

export function grantSnapshotKey(input: VerifySignedHumanMcpGrantInput) {
	return JSON.stringify([
		input.descopeUserId,
		input.mcpServerId,
		input.clientId,
		input.consentRevision,
		input.selectedTenantIds,
		input.targetOrganization ?? null,
	]);
}

export function recallGrantSnapshot(key: string) {
	const entry = lastGrantSnapshots.get(key);
	if (!entry) return undefined;
	if (Date.now() - entry.at > LAST_GRANT_SNAPSHOT_MAX_AGE_MS) {
		lastGrantSnapshots.delete(key);
		return undefined;
	}
	return entry;
}

export function rememberGrantSnapshot(
	key: string,
	snapshot: GrantSnapshot,
	narrowed: boolean,
) {
	lastGrantSnapshots.delete(key);
	lastGrantSnapshots.set(key, { snapshot, narrowed, at: Date.now() });
	if (lastGrantSnapshots.size > LAST_GRANT_SNAPSHOT_MAX_ENTRIES)
		lastGrantSnapshots.delete(lastGrantSnapshots.keys().next().value!);
}

/** Test seam: isolates keep snapshots across requests, test files do not. */
export function clearLastGrantSnapshots() {
	lastGrantSnapshots.clear();
}

export function providerFactsKey(
	input: Pick<
		VerifySignedHumanMcpGrantInput,
		"descopeUserId" | "mcpServerId" | "clientId" | "consentId"
	>,
	resource: { appId: string; organizationId: string | null },
) {
	return JSON.stringify([
		input.descopeUserId,
		input.mcpServerId,
		input.clientId,
		input.consentId,
		resource.appId,
		resource.organizationId,
	]);
}
