import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { isAppRuntimeManifest } from "@tedix/api-contract/utils/app-runtime";
import { getOsShareLinkById } from "@tedix/db/queries/os-shares";
import {
	getOsShareMemberEmail,
	isOsShareEmailInvited,
	touchOsShareSession,
} from "@tedix/db/queries/os-share-guests";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import type { DbQueryClient } from "@tedix/db/query-client";
import type {
	OsShareLinkRow,
	OsShareSessionRow,
} from "@tedix/db/schema/os-shares";
import {
	effectiveRole,
	guestAppRevisionId,
	isActive,
	stoppedByPrivateWorkspace,
	workspaceLinkAdmitsGuest,
	workspaceLinkAppRevisionId,
} from "./os-share-guest-access";
import { hashOsShareToken, TOKEN_SHAPE } from "./os-share-redemption";

export const SHARE_SESSION_PRINCIPAL_KIND = "share_session";
export const GUEST_ROLE = "use";

export interface GuestAppScope {
	organizationId: string;
	workspaceId: string;
	gadgetId: string;
	revisionId: string;
	shareLinkId: string;
	shareAccess: OsShareLinkRow["access"];
	shareSessionId: string;
	workspaceName: string;
	verifiedEmail?: string | null;
	/**
	 * True when this visitor may save changes to the app's files: the link
	 * carries the `edit` role, admits only invited people, and this session
	 * proved one of their emails.
	 */
	canEdit: boolean;
	app: { id: string; name: string; description: string | null };
}

/**
 * Resolve a guest's share session to the app it may use, or null. The link
 * must still be live and admit guests, the workspace must not have turned
 * private since the link was minted, and the app must still run its own code.
 * An app link names its app; a workspace link opens the app `appId` names,
 * which must be one of the workspace's own.
 */
export async function resolveGuestAppScope(
	db: DbQueryClient,
	sessionToken: unknown,
	appId?: unknown,
	now = new Date().toISOString(),
): Promise<GuestAppScope | null> {
	if (typeof sessionToken !== "string" || !TOKEN_SHAPE.test(sessionToken))
		return null;
	if (appId !== undefined && (typeof appId !== "string" || appId.length > 100))
		return null;
	const session = await touchOsShareSession(
		db,
		await hashOsShareToken(sessionToken),
		now,
	);
	return session ? resolveGuestAppLinkScope(db, session, now, appId) : null;
}

/**
 * The app and revision a guest link opens: the link's own app, or for a
 * workspace link one of the workspace's active apps that runs its own code.
 */
async function guestLinkApp(
	db: DbQueryClient,
	link: OsShareLinkRow,
	appId: string | undefined,
) {
	const appLink = link.resourceType === "gadget";
	const role = effectiveRole(link);
	if (appLink) {
		if (appId !== undefined && appId !== link.resourceId) return null;
		if (!(role === GUEST_ROLE || (role === "edit" && link.role === "edit")))
			return null;
	} else if (!appId || !workspaceLinkAdmitsGuest(link) || role !== GUEST_ROLE)
		return null;
	const gadget = await getOsGadget(db, {
		organizationId: link.organizationId,
		gadgetId: appLink ? link.resourceId : appId!,
	});
	if (
		!gadget ||
		gadget.status !== "active" ||
		(!appLink && gadget.workspaceId !== link.resourceId)
	)
		return null;
	const revisionId = appLink
		? guestAppRevisionId(link, gadget)
		: workspaceLinkAppRevisionId(link, gadget);
	const revision = revisionId
		? await getOsGadgetRevision(db, {
				organizationId: link.organizationId,
				revisionId,
			})
		: null;
	if (!revision || revision.gadgetId !== gadget.id) return null;
	try {
		if (
			!isAppRuntimeManifest(
				OsGadgetManifestSchema.parse(JSON.parse(revision.manifest)),
			)
		)
			return null;
	} catch {
		return null;
	}
	return { gadget, revisionId: revision.id };
}

/**
 * Whether the person a session was opened for may still use the link: anyone,
 * someone still on the invite list, or someone still in the organization.
 */
async function sessionStillAdmitted(
	db: DbQueryClient,
	link: OsShareLinkRow,
	email: string | null,
): Promise<boolean> {
	if (link.access === "anyone_with_link") return true;
	if (!email) return false;
	return link.access === "invited"
		? isOsShareEmailInvited(db, link.id, email)
		: (await getOsShareMemberEmail(db, link.organizationId, { email })) !==
				null;
}

export async function resolveGuestAppLinkScope(
	db: DbQueryClient,
	session: OsShareSessionRow,
	now: string,
	appId?: string,
): Promise<GuestAppScope | null> {
	const link = await getOsShareLinkById(db, session.shareLinkId);
	if (
		!link ||
		!isActive(link, now) ||
		!(await sessionStillAdmitted(db, link, session.verifiedEmail))
	)
		return null;
	const opened = await guestLinkApp(db, link, appId);
	if (!opened) return null;
	const { gadget, revisionId } = opened;
	const workspace = await getOsWorkspace(db, {
		organizationId: link.organizationId,
		workspaceId: gadget.workspaceId,
	});
	if (
		!workspace ||
		workspace.status !== "active" ||
		stoppedByPrivateWorkspace(link, workspace)
	)
		return null;
	return {
		organizationId: link.organizationId,
		workspaceId: workspace.id,
		// A file-only visitor never learns what a private workspace is called.
		workspaceName: workspace.visibility === "private" ? "" : workspace.name,
		gadgetId: gadget.id,
		revisionId,
		shareLinkId: link.id,
		shareAccess: link.access,
		shareSessionId: session.id,
		verifiedEmail: session.verifiedEmail,
		// The link's own role must say edit: a build link that policy limited
		// down keeps asking for a signed-in member and never lets a visitor save.
		canEdit:
			link.resourceType === "gadget" &&
			link.role === "edit" &&
			effectiveRole(link) === "edit" &&
			link.access === "invited" &&
			Boolean(session.verifiedEmail),
		app: { id: gadget.id, name: gadget.name, description: gadget.description },
	};
}
