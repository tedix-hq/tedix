import type { DescopeClient } from "@tedix/auth/descope";
import { appRelation, matchesRelation } from "./fga-relation-tuples";

/** Grant a tedi operator access to an app. */
export async function grantAppOperator(
	client: DescopeClient,
	descopeUserId: string,
	appId: string,
): Promise<void> {
	const resp = await client.management.fga.createRelations([
		appRelation(appId, "operator", descopeUserId),
	]);
	if (!resp.ok) {
		throw new Error(`Failed to grant app operator: ${JSON.stringify(resp)}`);
	}
}

/** Grant a tedi observer access to an app. */
export async function grantAppObserver(
	client: DescopeClient,
	descopeUserId: string,
	appId: string,
): Promise<void> {
	const resp = await client.management.fga.createRelations([
		appRelation(appId, "observer", descopeUserId),
	]);
	if (!resp.ok) {
		throw new Error(`Failed to grant app observer: ${JSON.stringify(resp)}`);
	}
}

/** Revoke a tedi's access to an app (both operator and observer). */
export async function revokeAppAccess(
	client: DescopeClient,
	descopeUserId: string,
	appId: string,
): Promise<void> {
	const resp = await client.management.fga.deleteRelations([
		appRelation(appId, "operator", descopeUserId),
		appRelation(appId, "observer", descopeUserId),
	]);
	if (!resp.ok) {
		throw new Error(`Failed to revoke app access: ${JSON.stringify(resp)}`);
	}
}

/**
 * Delete one exact app relation after the caller has independently proven that
 * the referenced app is stale. Keeping this primitive exact avoids broad
 * resource cleanup when repairing drift discovered by the cross-system audit.
 */
export async function deleteAppRelation(
	client: DescopeClient,
	descopeUserId: string,
	appId: string,
	relation: "operator" | "observer",
): Promise<void> {
	const resp = await client.management.fga.deleteRelations([
		appRelation(appId, relation, descopeUserId),
	]);
	if (!resp.ok) {
		throw new Error(`Failed to delete app relation: ${JSON.stringify(resp)}`);
	}
}

/**
 * A mutation must distinguish an absent relation from an unavailable or partial
 * provider check. Read-only permission checks can deny access on outage, but
 * using that fallback before a role change could destroy a real grant.
 */
export async function getAppRoleStateForMutation(
	client: DescopeClient,
	descopeUserId: string,
	appId: string,
): Promise<{ operator: boolean; observer: boolean }> {
	const resp = await client.management.fga.check([
		appRelation(appId, "operator", descopeUserId),
		appRelation(appId, "observer", descopeUserId),
	]);
	if (!resp.ok || !Array.isArray(resp.data)) {
		throw new Error("Unable to verify app FGA relations");
	}
	const result = { operator: false, observer: false };
	for (const role of ["operator", "observer"] as const) {
		const matching = resp.data.filter((entry) =>
			matchesRelation(entry.tuple, appRelation(appId, role, descopeUserId)),
		);
		if (matching.length !== 1) {
			throw new Error("Incomplete app FGA relation check");
		}
		result[role] = matching[0]!.allowed;
	}
	return result;
}

/** Delete all relations for the given app IDs during org teardown. */
export async function deleteAllAppRelations(
	client: DescopeClient,
	appIds: string[],
): Promise<void> {
	if (appIds.length === 0) return;
	const resp = await client.management.authz.deleteRelationsForIds(appIds);
	if (!resp.ok) {
		throw new Error(`Failed to delete app relations: ${JSON.stringify(resp)}`);
	}
}
