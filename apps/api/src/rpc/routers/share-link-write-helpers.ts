import {
	osShareEditRefusal,
	osShareFolderRefusal,
} from "@tedix/api-contract/schemas/os-share-links";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import type { OsShareLinkRow } from "@tedix/db/schema/os-shares";
import { cutWorkspaceAppSessions } from "../../services/os-app-session-revocation";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import type { queryDb } from "./share-link-shared";

export function validateShareLinkExpiry(expiresAt: string) {
	const expiry = Date.parse(expiresAt);
	if (!Number.isFinite(expiry) || expiry <= Date.now()) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"expiresAt must be a future timestamp",
		);
	}
}

export function validateShareLinkRole(
	resourceType: OsShareLinkRow["resourceType"],
	access: OsShareLinkRow["access"],
	role: OsShareLinkRow["role"],
) {
	const folderRefusal = osShareFolderRefusal({ resourceType, access, role });
	if (folderRefusal) throw createError(ErrorCodes.BAD_REQUEST, folderRefusal);
	if (resourceType === "gadget" && role === "viewer") {
		if (access !== "anyone_with_link")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"App review links require Anyone with the link",
			);
		return;
	}
	if (
		resourceType !== "folder" &&
		(resourceType === "output") !== (role === "viewer")
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			resourceType === "output"
				? "Output shares are read-only viewer links"
				: "App and workspace shares use the use, edit or build role",
		);
	// Checked against what the link becomes: widening the audience of a
	// link people can edit through is refused, never silently allowed.
	const editRefusal = osShareEditRefusal({ resourceType, access, role });
	if (editRefusal) throw createError(ErrorCodes.BAD_REQUEST, editRefusal);
}

/**
 * A guest who opened a runtime app through this link may still hold a signed
 * app session or be inside a call; the workspace's app host refuses sessions
 * minted for the link up to now and restarts its apps.
 */
export async function cutShareLinkAppSessions(
	context: BaseContext,
	db: ReturnType<typeof queryDb>,
	link: OsShareLinkRow,
) {
	if (link.resourceType !== "gadget") return;
	const gadget = await getOsGadget(db, {
		organizationId: link.organizationId,
		gadgetId: link.resourceId,
	});
	if (!gadget) return;
	await cutWorkspaceAppSessions(context.env, {
		organizationId: link.organizationId,
		workspaceId: gadget.workspaceId,
		principalIds: [link.id],
	});
}
