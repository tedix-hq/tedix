import type { DescopeClient } from "@tedix/auth/descope";
import { allowedRequestedRelations, appRelation } from "./fga-relation-tuples";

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
		appRelation(appId, "operator", descopeUserId),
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
		appRelation(appId, "operator", descopeUserId),
		appRelation(appId, "observer", descopeUserId),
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
		appRelation(appId, "operator", target),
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
		appRelation(appId, "observer", target),
	);
	const resp = await client.management.fga.check(relations);
	if (!resp.ok || !resp.data) {
		logUnavailableAppCheck("getAppObservers", resp);
		return [];
	}

	return allowedRequestedRelations(resp.data, relations).map((r) => r.target);
}
