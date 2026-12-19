import type { OsCollaboratorRole } from "@tedix/api-contract/schemas/os-collaborators";
import type { DbQueryClient } from "../../query-client";
import { readAuthContextCacheVersion } from "../auth-context-cache";
import { getOsWorkspaceForCollaboration } from "../os-collaborators/permission-graph";
import { getOsWorkspace } from "../os-workspaces/workspaces";
import { loadSessionRole, loadWorkspaceAccess } from "./load-access";

const ROLE_CACHE_TTL_MS = 15_000;
const ROLE_CACHE_LIMIT = 2_000;
const roleCache = new Map<
	string,
	{ version: string; role: OsCollaboratorRole | null; expiresAt: number }
>();

async function readRoleFence(database: DbQueryClient) {
	try {
		return await readAuthContextCacheVersion(database);
	} catch {
		// Without a readable fence nothing is reused.
		return undefined;
	}
}

/**
 * Workspace objects check every socket on every pushed event, and the collab
 * room rechecks every few seconds. A role is reused for 15 seconds only while
 * `auth_context_cache_state` keeps its version: triggers advance it on any
 * change to members, workspaces, access edges, share links or tedis, so a
 * revoke is seen by the next check.
 */
async function cachedRole(
	database: DbQueryClient,
	key: string,
	load: () => Promise<OsCollaboratorRole | null>,
): Promise<OsCollaboratorRole | null> {
	const version = await readRoleFence(database);
	if (!version) return load();
	const hit = roleCache.get(key);
	if (hit && hit.version === version && hit.expiresAt > Date.now())
		return hit.role;
	const role = await load();
	// A change during the load must never stamp the old role with a new version.
	if ((await readRoleFence(database)) === version) {
		roleCache.delete(key);
		roleCache.set(key, {
			version,
			role,
			expiresAt: Date.now() + ROLE_CACHE_TTL_MS,
		});
		if (roleCache.size > ROLE_CACHE_LIMIT)
			roleCache.delete(roleCache.keys().next().value!);
	}
	return role;
}

/** Revalidate a previously verified socket identity without storing its credentials. */
export async function readWorkspaceSessionRole(
	database: DbQueryClient,
	workspaceId: string,
	userId: string,
): Promise<OsCollaboratorRole | null> {
	return cachedRole(
		database,
		JSON.stringify(["session", workspaceId, userId]),
		async () =>
			loadSessionRole(
				database,
				await getOsWorkspaceForCollaboration(database, { workspaceId }),
				userId,
			),
	);
}

/** Current role for a principal authenticated by a trusted workspace ingress.
 * A tedi uses its own edge first, then its active personal owner's grant.
 * Organization membership alone never grants a tedi workspace access.
 */
export async function readWorkspaceRuntimeRole(
	database: DbQueryClient,
	scope: { organizationId: string; workspaceId: string },
	principal: { actorId: string; actorKind: string },
): Promise<OsCollaboratorRole | null> {
	if (principal.actorKind !== "tedi" && principal.actorKind !== "user")
		return null;
	return cachedRole(
		database,
		JSON.stringify([
			"runtime",
			scope.organizationId,
			scope.workspaceId,
			principal.actorKind,
			principal.actorId,
		]),
		async () => {
			const workspace = await getOsWorkspace(database, scope);
			if (!workspace || workspace.status !== "active") return null;
			if (principal.actorKind === "tedi")
				return (
					await loadWorkspaceAccess(
						database,
						workspace,
						principal.actorId,
						"tedi",
						{ collaborators: false },
					)
				).role;
			return loadSessionRole(database, workspace, principal.actorId);
		},
	);
}
