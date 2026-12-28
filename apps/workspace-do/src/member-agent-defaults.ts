import { operationAllowed } from "@tedix/api-contract/schemas/os-collaborators";
import {
	OS_PREFERENCES_NAMESPACE,
	type OsUserPreferences,
	OsUserPreferencesSchema,
} from "@tedix/api-contract/schemas/user-settings";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getMemberAccessByUserId } from "@tedix/db/queries/member-reads";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access/roles";
import { getUserConfig } from "@tedix/db/queries/user-configs";
import type { WorkspaceEnv, WorkspaceScope } from "./env";

export async function memberAgentDefaults(
	env: WorkspaceEnv,
	scope: WorkspaceScope,
	actorId: string,
) {
	return (await memberPreferences(env, scope, actorId))?.value.autonomy;
}

/**
 * Workspace actors use the identity-provider subject; preferences use the
 * canonical user id. Undefined for anyone but an active member.
 */
export async function memberPreferences(
	env: WorkspaceEnv,
	scope: WorkspaceScope,
	actorId: string,
) {
	const db = coreQueryDb(env);
	const role = await readWorkspaceRuntimeRole(db, scope, {
		actorKind: "user",
		actorId,
	});
	if (!operationAllowed(role, "app.chat"))
		throw new Error("Workspace access is required for this action.");
	const member = await getMemberAccessByUserId(
		db,
		scope.organizationId,
		actorId,
	);
	if (!member?.userId || member.status !== "active" || member.kind !== "human")
		return;
	const row = await getUserConfig(db, {
		userId: member.userId,
		namespace: OS_PREFERENCES_NAMESPACE,
		key: scope.organizationId,
	});
	const stored = OsUserPreferencesSchema.safeParse(row?.value).data;
	const value: Partial<OsUserPreferences> = stored ?? {};
	return { value };
}
