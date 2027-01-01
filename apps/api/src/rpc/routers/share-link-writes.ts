import {
	createOsShareLink,
	deleteOsShareLink,
	getScopedOsShareLink,
	restrictOsShareLink,
	revokeOsShareLink,
	updateOsShareLinkSettings,
} from "@tedix/db/queries/os-shares";
import { countActiveOsShareSessions } from "@tedix/db/queries/os-share-guests";
import { hasActiveHumanMembership } from "@tedix/db/queries/member-reads";
import { linkWorkspaceId } from "../../lib/os-share-guest-access";
import {
	generateOsSharePublicId,
	generateOsShareToken,
	hashOsShareToken,
} from "../../lib/os-share-redemption";
import { hashOsSharePassword } from "../../lib/os-share-password";
import { workspaceSkillCollaboration } from "../../services/workspace-skill-collaboration";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { resolveCreator } from "./workspace-request-context";
import {
	pinnedCatalogSheetSnapshot,
	pinnedWorkspaceSnapshot,
	requireAudienceLink,
	requireFolder,
	requireLink,
	requirePinnedRevision,
	requireResource,
	requireShareableOutputRevision,
} from "./share-link-guards";
import {
	audienceOs,
	authorOs,
	mapShareLink,
	queryDb,
	shareLinkTitle,
	shareUrlFor,
} from "./share-link-shared";
import {
	cutShareLinkAppSessions,
	validateShareLinkExpiry,
	validateShareLinkRole,
} from "./share-link-write-helpers";

/** A password guards one file link that anyone with the address can open. */
function requirePasswordFits(resourceType: string, access: string) {
	if (resourceType !== "output" || access !== "anyone_with_link")
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Only a public file link can have a password",
		);
}

async function createShare(
	context: BaseContext,
	input: Parameters<
		Parameters<typeof authorOs.shares.create.handler>[0]
	>[0]["input"],
	password?: string,
) {
	if (password !== undefined)
		requirePasswordFits(input.resourceType, input.access);
	const { resource, title, isPrivate } = await requireResource(
		context,
		input.resourceType,
		input.resourceId,
		input.folderPath,
	);
	if (input.folderPath)
		await requireFolder(context, resource.id, input.folderPath);
	if (input.expiresAt !== undefined) validateShareLinkExpiry(input.expiresAt);
	const creator = resolveCreator(context);
	const pinnedRevisionId =
		input.revisionMode === "pinned"
			? await requirePinnedRevision(
					context,
					input.resourceType,
					input.resourceId,
					input.pinnedRevisionId,
				)
			: null;
	const pinnedSnapshot =
		input.revisionMode === "pinned" && input.resourceType === "workspace"
			? await pinnedWorkspaceSnapshot(context, input.resourceId)
			: pinnedRevisionId &&
				  input.resourceType === "gadget" &&
				  "workspaceId" in resource &&
				  resource.workspaceId
				? await pinnedCatalogSheetSnapshot(
						context,
						{ id: resource.id, workspaceId: resource.workspaceId },
						pinnedRevisionId,
					)
				: null;
	if (input.resourceType === "output") {
		await requireShareableOutputRevision(
			context,
			input.resourceId,
			pinnedRevisionId,
		);
	}
	const token = generateOsShareToken();
	const urlFor = await shareUrlFor(context);
	const row = await createOsShareLink(queryDb(context), {
		id: crypto.randomUUID(),
		publicId: generateOsSharePublicId(),
		organizationId: resource.organizationId,
		resourceType: input.resourceType,
		resourceId: resource.id,
		folderPath: input.folderPath ?? null,
		tokenHash: await hashOsShareToken(token),
		access: input.access,
		role: input.role,
		revisionMode: input.revisionMode,
		pinnedRevisionId,
		pinnedSnapshot,
		note: input.note ?? null,
		policyMaxRole: null,
		policyReason: null,
		policyRestrictedAt: null,
		createdByKind: creator.kind,
		createdById: creator.id,
		createdAt: new Date().toISOString(),
		expiresAt: input.expiresAt ?? null,
		revokedAt: null,
		standalone: isPrivate ? true : null,
		passwordHash:
			password === undefined ? null : await hashOsSharePassword(password),
	});
	// The plaintext token exists only in this response — never again.
	return { share: mapShareLink(row, urlFor, title), token };
}

export const sharesCreate = authorOs.shares.create.handler(
	({ input, context }) => createShare(context, input),
);

export const sharesCreateProtected = authorOs.shares.createProtected.handler(
	({ input: { password, ...input }, context }) =>
		createShare(context, input, password),
);

/** Same people as other changes to a live link; setting one ends sessions. */
export const sharesSetPassword = audienceOs.shares.setPassword.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const db = queryDb(context);
		const { link: current } = await requireAudienceLink(context, input.shareId);
		if (input.password !== null)
			requirePasswordFits(current.resourceType, current.access);
		const result = await updateOsShareLinkSettings(db, {
			organizationId,
			shareLinkId: current.id,
			set: {
				passwordHash:
					input.password === null
						? null
						: await hashOsSharePassword(input.password),
			},
			endSessions: input.password !== null,
		});
		if (!result)
			throw createError(
				ErrorCodes.CONFLICT,
				"This link was deleted. Make a new link instead.",
			);
		return {
			share: mapShareLink(
				result.share,
				await shareUrlFor(context),
				await shareLinkTitle(context, result.share),
			),
			revokedSessionCount: result.revokedSessionCount,
		};
	},
);

export const sharesRevoke = authorOs.shares.revoke.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const db = queryDb(context);
		await requireLink(context, input.shareId);
		const revokedSessionCount = await countActiveOsShareSessions(
			db,
			input.shareId,
			new Date().toISOString(),
		);
		const row = await revokeOsShareLink(db, {
			organizationId,
			shareLinkId: input.shareId,
		});
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS share link not found");
		}
		await cutShareLinkAppSessions(context, db, row);
		return {
			share: mapShareLink(
				row,
				await shareUrlFor(context),
				await shareLinkTitle(context, row),
			),
			revokedSessionCount,
		};
	},
);

/**
 * Turn a link off and back on, keeping the same address. Off revokes live
 * sessions but stays reversible; back on revives the same public id, so
 * bookmarks and copied addresses never change.
 */
export const sharesSetDisabled = authorOs.shares.setDisabled.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const db = queryDb(context);
		const { link: current, isPrivate } = await requireLink(
			context,
			input.shareId,
		);
		if (current.revokedAt)
			throw createError(
				ErrorCodes.CONFLICT,
				"This link was deleted. Make a new link instead.",
			);
		if (
			!input.disabled &&
			current.createdByKind === "user" &&
			!(await hasActiveHumanMembership(db, organizationId, current.createdById))
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"The person who made this link is no longer a member. Make a replacement link to share this again.",
			);
		const disabledAt = input.disabled
			? (current.disabledAt ?? new Date().toISOString())
			: null;
		// Turning a file's or app's link on inside a private workspace is the
		// deliberate act that lets it open while the workspace stays private.
		const standalone =
			!input.disabled && isPrivate && current.resourceType !== "workspace"
				? true
				: current.standalone;
		const result = await updateOsShareLinkSettings(db, {
			organizationId,
			shareLinkId: current.id,
			set: { disabledAt, standalone },
			endSessions: input.disabled && current.disabledAt === null,
		});
		if (!result)
			throw createError(ErrorCodes.NOT_FOUND, "OS share link not found");
		if (input.disabled)
			await cutShareLinkAppSessions(context, db, result.share);
		return {
			share: mapShareLink(
				result.share,
				await shareUrlFor(context),
				await shareLinkTitle(context, result.share),
			),
			revokedSessionCount: result.revokedSessionCount,
		};
	},
);

const ROLE_RANK = { viewer: 0, use: 1, edit: 2, build: 3 } as const;

/**
 * Edit an active link without minting a new token. Organization owners and
 * admins may change who a live link reaches, and so may the people who run
 * the private workspace its file is in.
 */
export const sharesUpdate = audienceOs.shares.update.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const db = queryDb(context);
		const { link: current } = await requireAudienceLink(context, input.shareId);
		if (current.resourceType === "selection")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Make a new client share to change who or what it reaches",
			);
		if (current.revokedAt && input.guestSkillReadSlots === undefined)
			throw createError(
				ErrorCodes.CONFLICT,
				"This link was deleted. Make a new link instead.",
			);
		const role = input.role ?? current.role;
		if (
			current.resourceType === "gadget" &&
			role !== current.role &&
			(role === "viewer" || current.role === "viewer")
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Make a new link to change between app access and review access",
			);
		const guestGrants =
			input.guestSkillReadSlots === undefined
				? undefined
				: await (
						await import("../../services/os-share-skill-read-grants")
					).prepareGuestSkillReadGrants(
						context,
						{ ...current, role, access: input.access ?? current.access },
						input.guestSkillReadSlots,
					);
		const access = input.access ?? current.access;
		validateShareLinkRole(current.resourceType, access, role);
		const expiresAt =
			input.expiresAt === undefined ? current.expiresAt : input.expiresAt;
		if (input.expiresAt) validateShareLinkExpiry(input.expiresAt);
		const note =
			input.note === undefined ? current.note : input.note?.trim() || null;
		const narrowed = ROLE_RANK[role] < ROLE_RANK[current.role];
		// Anyone who opened the link under a wider audience must come back
		// through the new one; widening to anyone_with_link cuts nobody off.
		const audienceChanged =
			access !== current.access && access !== "anyone_with_link";
		const expiresSooner =
			expiresAt !== null &&
			(current.expiresAt === null ||
				Date.parse(expiresAt) < Date.parse(current.expiresAt));
		const endSessions = narrowed || audienceChanged || expiresSooner;
		const result = await updateOsShareLinkSettings(db, {
			organizationId,
			shareLinkId: current.id,
			set: { role, access, note, expiresAt },
			endSessions,
		});
		if (!result)
			throw createError(
				ErrorCodes.CONFLICT,
				"This link was deleted. Make a new link instead.",
			);
		if (guestGrants !== undefined)
			await workspaceSkillCollaboration({
				operation: "setShareGrants",
				params: {
					organizationId,
					workspaceId: guestGrants.workspaceId,
					gadgetId: guestGrants.gadgetId,
					shareLinkId: current.id,
				},
				grants: guestGrants.grants,
			});
		if (endSessions || guestGrants !== undefined)
			await cutShareLinkAppSessions(context, db, result.share);
		return {
			share: mapShareLink(
				result.share,
				await shareUrlFor(context),
				await shareLinkTitle(context, result.share),
			),
			revokedSessionCount: result.revokedSessionCount,
		};
	},
);

export const sharesRestrict = authorOs.shares.restrict.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const db = queryDb(context);
		const { link: current } = await requireLink(context, input.shareId);
		if (ROLE_RANK[input.maxRole] > ROLE_RANK[current.role]) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Policy restriction cannot widen the authored share role",
			);
		}
		const result = await restrictOsShareLink(db, {
			organizationId,
			shareLinkId: input.shareId,
			maxRole: input.maxRole,
			reason: input.reason,
		});
		if (!result) {
			const latest = await getScopedOsShareLink(db, {
				organizationId,
				shareLinkId: input.shareId,
			});
			if (!latest)
				throw createError(ErrorCodes.NOT_FOUND, "OS share link not found");
			throw createError(
				ErrorCodes.CONFLICT,
				"Policy restriction cannot clear or widen the current ceiling",
			);
		}
		await cutShareLinkAppSessions(context, db, result.share);
		return {
			share: mapShareLink(
				result.share,
				await shareUrlFor(context),
				await shareLinkTitle(context, result.share),
			),
			revokedSessionCount: result.revokedSessionCount,
		};
	},
);

export const sharesDelete = audienceOs.shares.delete.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const db = queryDb(context);
		const { link: row } = await requireAudienceLink(context, input.shareId);
		// Delete is the permanent counterpart to turning a link off: stamp the
		// terminal revocation and cut sessions before removing the row.
		if (!row.revokedAt) {
			const revoked = await revokeOsShareLink(db, {
				organizationId,
				shareLinkId: row.id,
			});
			if (revoked) await cutShareLinkAppSessions(context, db, revoked);
		}
		if (row.resourceType === "gadget") {
			const workspaceId = await linkWorkspaceId(db, row);
			if (workspaceId)
				await workspaceSkillCollaboration({
					operation: "setShareGrants",
					params: {
						organizationId,
						workspaceId,
						gadgetId: row.resourceId,
						shareLinkId: row.id,
					},
					grants: [],
				});
		}
		const removed = await deleteOsShareLink(db, {
			organizationId,
			shareLinkId: row.id,
		});
		if (!removed)
			throw createError(ErrorCodes.NOT_FOUND, "OS share link not found");
		return { deleted: true as const };
	},
);
