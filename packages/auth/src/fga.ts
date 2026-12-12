/**
 * @tedix/auth - Fine-Grained Authorization (FGA)
 *
 * Wraps Descope's FGA API for tedi-app permission management.
 *
 * Schema (Descope `AuthZ 1.0` DSL — NOT OpenFGA `model schema 1.1`, which the
 * Descope parser rejects with E172008):
 *   model AuthZ 1.0
 *   type user
 *   type app
 *     relation operator: user
 *     relation observer: user
 *
 * SDK methods used:
 * - management.fga.createRelations(relations)
 * - management.fga.deleteRelations(relations)
 * - management.fga.check(relations)
 * - management.authz.targetsRelations(targets)
 * - management.authz.resourceRelations(resource)
 * - management.authz.deleteRelationsForIds(ids)
 */

import type { DescopeClient } from "@tedix/auth/descope";

// =============================================================================
// HELPERS
// =============================================================================

function rel(appId: string, relation: string, descopeUserId: string) {
	return {
		resource: appId,
		resourceType: "app",
		relation,
		target: descopeUserId,
		targetType: "user",
	};
}

type AppRelation = ReturnType<typeof rel>;
type CheckedRelation = {
	allowed: boolean;
	tuple: Omit<AppRelation, "resourceType" | "targetType"> & {
		resourceType?: string;
		targetType?: string;
	};
};

// Descope answers an untyped target with targetType "none" (seen live on every
// app grant), and may leave a type empty. Both mean unset; rejecting them hid
// every tedi's real app grant from 2 Nov.
function typeMatches(answered: string | undefined, expected: string) {
	return !answered || answered === "none" || answered === expected;
}

function matchesRelation(
	tuple: CheckedRelation["tuple"],
	expected: AppRelation,
) {
	return (
		tuple.resource === expected.resource &&
		tuple.target === expected.target &&
		tuple.relation === expected.relation &&
		typeMatches(tuple.resourceType, "app") &&
		typeMatches(tuple.targetType, "user")
	);
}

/** Names which fields of a rejected allowed answer differed; no identifiers. */
function logRejectedAllowedAnswer(
	results: CheckedRelation[],
	expected: AppRelation,
	matchingCount: number,
): void {
	const candidate = results.find(
		(entry) =>
			entry.allowed === true &&
			entry.tuple.resource === expected.resource &&
			entry.tuple.relation === expected.relation,
	);
	if (!candidate) return;
	console.warn("[FGA] Allowed app answer rejected", {
		matchingCount,
		targetMatches: candidate.tuple.target === expected.target,
		resourceType: candidate.tuple.resourceType ?? null,
		targetType: candidate.tuple.targetType ?? null,
	});
}

// Provider answers cannot expand the requested objects or principals. Repeated
// identical answers agree; an allow/deny pair for the same tuple is ambiguous.
function allowedRequestedRelations(
	results: CheckedRelation[],
	requested: AppRelation[],
): AppRelation[] {
	return requested.filter((expected) => {
		const matching = results.filter((entry) =>
			matchesRelation(entry.tuple, expected),
		);
		const allowed =
			matching.length > 0 && matching.every((entry) => entry.allowed === true);
		if (!allowed && matching.length !== 1) {
			logRejectedAllowedAnswer(results, expected, matching.length);
		}
		return allowed;
	});
}

/**
 * App-assignment checks are runtime authorization gates. A failed provider
 * response must still deny access without making every tedi request fail, but
 * it must be visible to operators instead of looking like a genuine empty
 * assignment. Keep identities and resource IDs out of the log.
 */
function logUnavailableAppCheck(
	operation: string,
	response: { ok: boolean; error?: { errorCode?: string } | null },
): void {
	console.error("[FGA] App assignment check unavailable", {
		operation,
		reason: response.ok ? "missing_data" : "provider_failure",
		providerCode: response.error?.errorCode ?? null,
	});
}

// =============================================================================
// RELATIONS — Tedi ↔ App
// =============================================================================

/**
 * Grant a tedi operator access to an app.
 */
export async function grantAppOperator(
	client: DescopeClient,
	descopeUserId: string,
	appId: string,
): Promise<void> {
	const resp = await client.management.fga.createRelations([
		rel(appId, "operator", descopeUserId),
	]);
	if (!resp.ok) {
		throw new Error(`Failed to grant app operator: ${JSON.stringify(resp)}`);
	}
}

/**
 * Grant a tedi observer access to an app.
 */
export async function grantAppObserver(
	client: DescopeClient,
	descopeUserId: string,
	appId: string,
): Promise<void> {
	const resp = await client.management.fga.createRelations([
		rel(appId, "observer", descopeUserId),
	]);
	if (!resp.ok) {
		throw new Error(`Failed to grant app observer: ${JSON.stringify(resp)}`);
	}
}

/**
 * Revoke a tedi's access to an app (both operator and observer).
 */
export async function revokeAppAccess(
	client: DescopeClient,
	descopeUserId: string,
	appId: string,
): Promise<void> {
	const resp = await client.management.fga.deleteRelations([
		rel(appId, "operator", descopeUserId),
		rel(appId, "observer", descopeUserId),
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
		rel(appId, relation, descopeUserId),
	]);
	if (!resp.ok) {
		throw new Error(`Failed to delete app relation: ${JSON.stringify(resp)}`);
	}
}

// =============================================================================
// CHECKS
// =============================================================================

/**
 * Batch check — which apps can a tedi operate?
 * Single batch check call — one API request for N checks.
 */
export async function getOperableApps(
	client: DescopeClient,
	descopeUserId: string,
	appIds: string[],
): Promise<string[]> {
	if (appIds.length === 0) return [];

	const relations = appIds.map((appId) =>
		rel(appId, "operator", descopeUserId),
	);
	const resp = await client.management.fga.check(relations);
	if (!resp.ok || !resp.data) {
		logUnavailableAppCheck("getOperableApps", resp);
		return [];
	}

	return allowedRequestedRelations(resp.data, relations).map((r) => r.resource);
}

/**
 * Batch resolve current app roles for a tedi across a set of app IDs.
 * Operator wins over observer when both relations are present.
 */
export async function getAssignedAppRoles(
	client: DescopeClient,
	descopeUserId: string,
	appIds: string[],
): Promise<Record<string, "operator" | "observer">> {
	return (
		(await checkAssignedAppRoles(
			client,
			descopeUserId,
			appIds,
			"getAssignedAppRoles",
			false,
		)) ?? {}
	);
}

/** The provider could not answer an app-assignment check. Retry later. */
export class AppAssignmentCheckUnavailableError extends Error {
	constructor() {
		super("App assignment check unavailable");
		this.name = "AppAssignmentCheckUnavailableError";
	}
}

/**
 * Like `getAssignedAppRoles`, but an unavailable provider throws
 * `AppAssignmentCheckUnavailableError` instead of reading as "no grants", so a
 * caller can keep its last-known-good state rather than replacing it with an
 * empty one.
 */
export async function getAssignedAppRolesOrThrow(
	client: DescopeClient,
	descopeUserId: string,
	appIds: string[],
): Promise<Record<string, "operator" | "observer">> {
	const roles = await checkAssignedAppRoles(
		client,
		descopeUserId,
		appIds,
		"getAssignedAppRolesOrThrow",
		true,
	);
	if (!roles) throw new AppAssignmentCheckUnavailableError();
	return roles;
}

async function checkAssignedAppRoles(
	client: DescopeClient,
	descopeUserId: string,
	appIds: string[],
	operation: string,
	catchThrown: boolean,
): Promise<Record<string, "operator" | "observer"> | null> {
	if (appIds.length === 0) return {};

	const relations = appIds.flatMap((appId) => [
		rel(appId, "operator", descopeUserId),
		rel(appId, "observer", descopeUserId),
	]);

	let resp: Awaited<ReturnType<typeof client.management.fga.check>>;
	try {
		resp = await client.management.fga.check(relations);
	} catch (error) {
		if (!catchThrown) throw error;
		// The SDK throws (for example a SyntaxError parsing a 502 HTML body)
		// instead of returning `ok: false` for some gateway failures.
		logUnavailableAppCheck(operation, { ok: false });
		return null;
	}
	if (!resp.ok || !resp.data) {
		logUnavailableAppCheck(operation, resp);
		return null;
	}

	const roles: Record<string, "operator" | "observer"> = {};
	for (const relation of allowedRequestedRelations(resp.data, relations)) {
		if (relation.relation === "operator") {
			roles[relation.resource] = "operator";
		} else if (!roles[relation.resource] && relation.relation === "observer") {
			roles[relation.resource] = "observer";
		}
	}
	return roles;
}

/**
 * A mutation must distinguish an absent relation from an unavailable or partial
 * provider check. The read-only listing above deliberately returns no access on
 * outage; using that fallback before a role change could destroy a real grant.
 */
export async function getAppRoleStateForMutation(
	client: DescopeClient,
	descopeUserId: string,
	appId: string,
): Promise<{ operator: boolean; observer: boolean }> {
	const resp = await client.management.fga.check([
		rel(appId, "operator", descopeUserId),
		rel(appId, "observer", descopeUserId),
	]);
	if (!resp.ok || !Array.isArray(resp.data)) {
		throw new Error("Unable to verify app FGA relations");
	}
	const result = { operator: false, observer: false };
	for (const role of ["operator", "observer"] as const) {
		const matching = resp.data.filter((entry) =>
			matchesRelation(entry.tuple, rel(appId, role, descopeUserId)),
		);
		if (matching.length !== 1) {
			throw new Error("Incomplete app FGA relation check");
		}
		result[role] = matching[0]!.allowed;
	}
	return result;
}

/**
 * Which of the given targets can operate an app?
 * Batch-checks candidateTargets against a single app.
 */
export async function getAppOperators(
	client: DescopeClient,
	appId: string,
	candidateTargets: string[],
): Promise<string[]> {
	if (candidateTargets.length === 0) return [];

	const relations = candidateTargets.map((target) =>
		rel(appId, "operator", target),
	);
	const resp = await client.management.fga.check(relations);
	if (!resp.ok || !resp.data) {
		logUnavailableAppCheck("getAppOperators", resp);
		return [];
	}

	return allowedRequestedRelations(resp.data, relations).map((r) => r.target);
}

/**
 * Which of the given targets can observe an app?
 * Batch-checks candidateTargets against a single app.
 */
export async function getAppObservers(
	client: DescopeClient,
	appId: string,
	candidateTargets: string[],
): Promise<string[]> {
	if (candidateTargets.length === 0) return [];

	const relations = candidateTargets.map((target) =>
		rel(appId, "observer", target),
	);
	const resp = await client.management.fga.check(relations);
	if (!resp.ok || !resp.data) {
		logUnavailableAppCheck("getAppObservers", resp);
		return [];
	}

	return allowedRequestedRelations(resp.data, relations).map((r) => r.target);
}

// =============================================================================
// AUTHZ QUERY — Direct queries (no candidate lists)
// =============================================================================

/**
 * The row shape the direct relation queries return — Descope's `AuthzRelation`
 * narrowed to the fields Tedix reads.
 *
 * `target` stays optional because Descope also models target-SET relations,
 * which carry `targetSetResource` instead of a `target`. Tedix never writes
 * one, so a row without a target is itself drift a caller must be able to see
 * rather than a shape we may assume away.
 */
export type FgaRelationRow = {
	target?: string;
	relationDefinition: string;
	namespace: string;
	resource: string;
};

/**
 * Query all relations for a set of tedi user IDs.
 * Bulk query — single call for multiple targets.
 *
 * THROWS on a failed query rather than returning empty. The distinction is
 * load-bearing for the only caller: `getDescopeAihDriftReport` has a
 * purpose-built `fga_relation_audit_unavailable` warning ("stale tedi app
 * assignments may be hidden") that it raises from `fgaQueryError`, and it sets
 * that only from a `catch`. While this returned `[]` on a non-ok response, a
 * Descope FGA outage produced zero relations, no warning, and therefore zero
 * `fga_relation_missing_d1_app` issues — a report that read as a clean bill of
 * health, generated by a query that never succeeded. An audit that cannot
 * distinguish "nothing is wrong" from "I could not look" is worse than no
 * audit, because it is trusted.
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
 * Query every relation held ON one app resource — the read that answers "who
 * can operate this app?" without a candidate list.
 *
 * THROWS on a failed query, for the same reason `queryTediRelations` does: an
 * empty relation list is indistinguishable from "the query never succeeded",
 * and returning `[]` on a non-ok response answers "nobody holds any relation
 * on this app" — the strongest possible claim — from no evidence at all.
 *
 * Deliberately NOT the shape of `getOperableApps` / `getAssignedAppRoles`
 * above, which do return `[]` on a non-ok response. Those are permission
 * CHECKS whose callers read empty as denial, so an outage there fails closed.
 * This is an audit READ whose caller reads empty as a fact about Descope, so
 * the same silence would fail open into a false clean bill of health.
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

// =============================================================================
// FGA CLEANUP
// =============================================================================

/**
 * Delete ALL FGA relations for given app IDs.
 * Useful for org teardown — removes all operator/observer grants at once.
 */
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
