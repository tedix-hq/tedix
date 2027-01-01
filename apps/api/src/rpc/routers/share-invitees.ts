import { findTedixPersonByEmail } from "@tedix/db/queries/os-collaborators/people";
import {
	addOsShareLinkInvitee,
	getOsShareMemberEmail,
	listOsShareEmailOpens,
	listOsShareLinkInvitees,
	removeOsShareLinkInvitee,
	setOsShareLinkInviteeRole,
	summarizeOsShareOpens,
} from "@tedix/db/queries/os-share-guests";
import { announceShareRecipient } from "@tedix/db/queries/shares-received";
import type { OsShareFileRole } from "@tedix/api-contract/schemas/os-share-links";
import type { DbQueryClient } from "@tedix/db/query-client";
import type {
	OsShareLinkInviteeRow,
	OsShareLinkRow,
} from "@tedix/db/schema/os-shares";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { resolveCreator } from "./workspace-request-context";
import { requireAudienceLink } from "./share-link-guards";
import { audienceOs, queryDb } from "./share-link-shared";

function mapInvitee(row: OsShareLinkInviteeRow) {
	return {
		id: row.id,
		shareLinkId: row.shareLinkId,
		email: row.email,
		userId: row.userId,
		name: row.name,
		fileRole: row.role ?? ("view" as const),
		addedByKind: row.addedByKind,
		addedById: row.addedById,
		addedAt: row.addedAt,
	};
}

/** Requires a link in the caller's organization that has not been revoked. */
async function requireActiveShareLink(context: BaseContext, shareId: string) {
	const { link: row } = await requireAudienceLink(context, shareId);
	if (row.revokedAt)
		throw createError(
			ErrorCodes.CONFLICT,
			"This link was deleted. Make a new link instead.",
		);
	return row;
}

// The invite list decides who a live link reaches, so it sits with the other
// audience edits; reading it needs the same authority.
export const inviteesList = audienceOs.shares.invitees.list.handler(
	async ({ input, context }) => {
		const link = await requireActiveShareLink(context, input.shareId);
		const rows = await listOsShareLinkInvitees(queryDb(context), {
			organizationId: link.organizationId,
			shareLinkId: link.id,
		});
		const scope = {
			organizationId: link.organizationId,
			shareLinkId: link.id,
		};
		const { colleagues, ...history } = await summarizeOsShareOpens(
			queryDb(context),
			scope,
		);
		return {
			items: rows.map(mapInvitee),
			// Names follow the link's access now: an open link names nobody.
			opens:
				link.access === "invited"
					? await listOsShareEmailOpens(queryDb(context), scope)
					: [],
			openHistory: {
				...history,
				...(link.access === "organization" ? { colleagues } : {}),
			},
		};
	},
);

/** Commenting and editing are for one living file and a colleague by name. */
async function requireFileRoleFits(
	db: DbQueryClient,
	link: OsShareLinkRow,
	person: { userId: string | null; email: string },
) {
	const refuse = (message: string) =>
		createError(ErrorCodes.BAD_REQUEST, message);
	if (link.resourceType !== "output" || link.access !== "invited")
		throw refuse(
			"Can comment and Can edit are for people invited by name to one file.",
		);
	if (link.revisionMode !== "living")
		throw refuse(
			"This link shows a saved version, which cannot change. Let it show the latest version first.",
		);
	const { organizationId } = link;
	const member =
		(person.userId &&
			(await getOsShareMemberEmail(db, organizationId, {
				userId: person.userId,
			}))) ||
		(await getOsShareMemberEmail(db, organizationId, {
			email: person.email.trim().toLowerCase(),
		}));
	if (!member)
		throw refuse(
			"Only people in your organization can comment or edit. Others can view the file.",
		);
}

/** Adds the person and tells them. The caller must be allowed to; see `requireAudienceLink`. */
export async function inviteToShareLink(
	context: BaseContext,
	input: {
		shareId: string;
		email: string;
		fileRole?: OsShareFileRole;
		note?: string;
	},
) {
	const link = await requireActiveShareLink(context, input.shareId);
	if (link.resourceType === "selection")
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Client shares are for one recipient. Make a new share to invite someone else.",
		);
	const db = queryDb(context);
	const person = await findTedixPersonByEmail(db, input.email);
	if (input.fileRole && input.fileRole !== "view")
		await requireFileRoleFits(db, link, {
			userId: person?.userId ?? null,
			email: input.email,
		});
	const role =
		input.fileRole === undefined || input.fileRole === "view"
			? null
			: input.fileRole;
	const creator = resolveCreator(context);
	const row = await addOsShareLinkInvitee(db, {
		id: crypto.randomUUID(),
		organizationId: link.organizationId,
		shareLinkId: link.id,
		email: input.email.trim().toLowerCase(),
		userId: person?.userId ?? null,
		name: person?.name ?? null,
		note: input.note || null,
		role,
		addedByKind: creator.kind,
		addedById: creator.id,
		addedAt: new Date().toISOString(),
		unread: true,
	});
	if (input.fileRole !== undefined && row.role !== role) {
		await setOsShareLinkInviteeRole(db, {
			organizationId: link.organizationId,
			shareLinkId: link.id,
			inviteeId: row.id,
			role,
		});
		row.role = role;
	}
	await announceShareRecipient(db, link.organizationId, {
		subject: row.userId,
		email: row.email,
	});
	return row;
}

export const inviteesAdd = audienceOs.shares.invitees.add.handler(
	async ({ input, context }) => ({
		invitee: mapInvitee(await inviteToShareLink(context, input)),
	}),
);

export const inviteesRemove = audienceOs.shares.invitees.remove.handler(
	async ({ input, context }) => {
		const link = await requireActiveShareLink(context, input.shareId);
		if (link.resourceType === "selection")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Revoke the client share to end access.",
			);
		const removed = await removeOsShareLinkInvitee(queryDb(context), {
			organizationId: link.organizationId,
			shareLinkId: link.id,
			inviteeId: input.inviteeId,
		});
		return { removed };
	},
);
