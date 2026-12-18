import type { WorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import { getLiveOsShareSession } from "@tedix/db/queries/os-share-guests";
import type { DbQueryClient } from "@tedix/db/query-client";
import {
	type GuestAppScope,
	GUEST_ROLE,
	resolveGuestAppLinkScope,
	SHARE_SESSION_PRINCIPAL_KIND,
} from "./os-share-app-scope";

/** Reauthorize a verified app session at the server's resource callback. */
export async function resolveGuestAppCapabilityScope(
	db: DbQueryClient,
	appSession: WorkspaceAppSession,
	now = new Date().toISOString(),
): Promise<GuestAppScope | null> {
	if (
		appSession.principal.kind !== SHARE_SESSION_PRINCIPAL_KIND ||
		appSession.role !== GUEST_ROLE ||
		!appSession.shareLinkId ||
		appSession.actorUserId !== undefined ||
		appSession.previewId !== undefined
	)
		return null;
	const session = await getLiveOsShareSession(db, appSession.principal.id, now);
	if (!session) return null;
	const scope = await resolveGuestAppLinkScope(
		db,
		session,
		now,
		appSession.gadgetId,
	);
	if (
		!scope ||
		scope.shareLinkId !== appSession.shareLinkId ||
		scope.organizationId !== appSession.organizationId ||
		scope.workspaceId !== appSession.workspaceId ||
		scope.gadgetId !== appSession.gadgetId ||
		scope.revisionId !== appSession.revisionId
	)
		return null;
	return scope;
}
