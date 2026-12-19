import type { DescopeClient } from "@tedix/auth/descope";

/**
 * Descope also models target-set relations, which carry `targetSetResource`
 * instead of a `target`. Tedix never writes those rows but exposes them as
 * possible drift.
 */
export type FgaRelationRow = {
	target?: string;
	relationDefinition: string;
	namespace: string;
	resource: string;
};

/**
 * Query all relations for a set of tedi user IDs in one request.
 * Throws on provider failure so a drift audit cannot mistake an outage for
 * an empty relation list.
 */
export async function queryTediRelations(
	client: DescopeClient,
	descopeUserIds: string[],
): Promise<FgaRelationRow[]> {
	if (descopeUserIds.length === 0) return [];
	const resp = await client.management.authz.targetsRelations(descopeUserIds);
	if (!resp.ok || !resp.data) {
		throw new Error(
			`FGA targetsRelations query failed: ${resp.error?.errorDescription ?? resp.error?.errorMessage ?? `ok=${resp.ok}`}`,
		);
	}
	return resp.data;
}

/**
 * Query every relation on one app without a candidate list.
 * Like `queryTediRelations`, throws if the provider cannot answer.
 */
export async function queryAppRelations(
	client: DescopeClient,
	appId: string,
): Promise<FgaRelationRow[]> {
	const resp = await client.management.authz.resourceRelations(appId);
	if (!resp.ok || !resp.data) {
		throw new Error(
			`FGA resourceRelations query failed: ${resp.error?.errorDescription ?? resp.error?.errorMessage ?? `ok=${resp.ok}`}`,
		);
	}
	return resp.data;
}
