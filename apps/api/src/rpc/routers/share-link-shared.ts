import { implement } from "@orpc/server";
import { osSharesContract } from "@tedix/api-contract/contracts/os-shares";
import type { OsShareLink } from "@tedix/api-contract/schemas/os-share-links";
import { outputFolderName } from "@tedix/api-contract/utils/os-output-folder";
import { osShareTitleSlug } from "@tedix/api-contract/utils/share-slug";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getOrganizationProfile } from "@tedix/db/queries/organizations/records";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import type { OsShareLinkRow } from "@tedix/db/schema/os-shares";
import { clientSharePlan } from "../../lib/os-client-share";
import { requiresSharePassword } from "../../lib/os-share-password";
import { osShareUrl } from "../../lib/os-share-redemption";
import { getOsOutput } from "../../services/workspace-output-storage-reads";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_SHARES_AUDIT } from "../os-audit-shares";

export const osSharesOs = implement(osSharesContract).$context<BaseContext>();
const authed = osSharesOs.use(withAuth).use(osAudit(OS_SHARES_AUDIT));
// Share links govern read access to tenant OS outputs, so they sit on the
// same two planes as the os-workspaces domain they expose: listing is os:read,
// minting/revoking a link is authoring authority over the shared output
// (os:author), plus the apps:read /
// apps:write machine scopes.
export const readOs = authed.use(AUTHZ.osRead);
export const authorOs = authed.use(AUTHZ.osAuthor);
// Changing who a live link reaches is for organization owners and admins,
// and for the people who run the private workspace the link's file is in.
// `requireAudienceLink` makes that check on the link itself.
export const audienceOs = authed.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"requireAudienceLink: os:admin, or the owner or a build collaborator of the private workspace holding the link's file",
		},
		"apps:write",
	),
);

export function queryDb(context: BaseContext) {
	return coreQueryDb(context.env);
}

/**
 * The organization's own OS host, where its share links resolve. Read once
 * per call; the slug never changes within one.
 */
export async function shareUrlFor(
	context: BaseContext,
): Promise<(publicId: string, slug?: string) => string> {
	const organization = await getOrganizationProfile(
		queryDb(context),
		requireOrgId(context),
	);
	if (!organization)
		throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
	return (publicId, slug) =>
		osShareUrl(context.env, organization.slug, publicId, slug);
}

/** The title a link's readable address suffix is made from, or null when the resource is gone. */
export async function shareLinkTitle(
	context: BaseContext,
	link: OsShareLinkRow,
): Promise<string | null> {
	const db = queryDb(context);
	const organizationId = link.organizationId;
	if (link.resourceType === "selection")
		return clientSharePlan(link)?.title ?? null;
	if (link.resourceType === "folder") return outputFolderName(link.folderPath);
	if (link.resourceType === "output") {
		const output = await getOsOutput(db, {
			organizationId,
			outputId: link.resourceId,
		});
		return output?.title ?? null;
	}
	if (link.resourceType === "gadget") {
		const gadget = await getOsGadget(db, {
			organizationId,
			gadgetId: link.resourceId,
		});
		return gadget?.name ?? null;
	}
	const workspace = await getOsWorkspace(db, {
		organizationId,
		workspaceId: link.resourceId,
	});
	return workspace?.name ?? null;
}

/** Wire shape for one share link. The token hash never leaves the store. */
export function mapShareLink(
	row: OsShareLinkRow,
	urlFor: (publicId: string, slug?: string) => string,
	title?: string | null,
	stoppedByPrivacy = false,
): OsShareLink {
	// Every row has a permanent id after the backfill migration; the create
	// path always sets one.
	const publicId = row.publicId ?? "";
	// Chat guest links have their own routes and are never listed here.
	if (row.resourceType === "chat")
		throw createError(ErrorCodes.NOT_FOUND, "OS share link not found");
	return {
		id: row.id,
		publicId,
		// An address that may stop working, or that a password guards, never
		// carries the shared title.
		url: urlFor(
			publicId,
			row.expiresAt || requiresSharePassword(row)
				? undefined
				: osShareTitleSlug(title),
		),
		organizationId: row.organizationId,
		resourceType: row.resourceType,
		resourceId: row.resourceId,
		...(row.folderPath ? { folderPath: row.folderPath } : {}),
		access: row.access,
		role: row.role,
		revisionMode: row.revisionMode,
		pinnedRevisionId: row.pinnedRevisionId,
		note: row.note,
		policyMaxRole: row.policyMaxRole,
		policyReason: row.policyReason,
		policyRestrictedAt: row.policyRestrictedAt,
		createdByKind: row.createdByKind,
		createdById: row.createdById,
		createdAt: row.createdAt,
		expiresAt: row.expiresAt,
		revokedAt: row.revokedAt,
		disabledAt: row.disabledAt,
		...(requiresSharePassword(row) ? { hasPassword: true } : {}),
		...(stoppedByPrivacy ? { stoppedByPrivateWorkspace: true } : {}),
	};
}
