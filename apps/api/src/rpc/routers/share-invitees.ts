import { findTedixPersonByEmail } from "@tedix/db/queries/os-collaborators/people";
import {
	addOsShareLinkInvitee,
	listOsShareEmailOpens,
	listOsShareLinkInvitees,
	removeOsShareLinkInvitee,
} from "@tedix/db/queries/os-share-guests";
import { announceShareRecipient } from "@tedix/db/queries/shares-received";
import type { OsShareLinkInviteeRow } from "@tedix/db/schema/os-shares";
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
		return {
			items: rows.map(mapInvitee),
			opens: await listOsShareEmailOpens(queryDb(context), {
				organizationId: link.organizationId,
				shareLinkId: link.id,
			}),
		};
	},
);

/** Adds the person and tells them. The caller must be allowed to; see `requireAudienceLink`. */
export async function inviteToShareLink(
	context: BaseContext,
	input: { shareId: string; email: string },
) {
	const link = await requireActiveShareLink(context, input.shareId);
	const db = queryDb(context);
	const person = await findTedixPersonByEmail(db, input.email);
	const creator = resolveCreator(context);
	const row = await addOsShareLinkInvitee(db, {
		id: crypto.randomUUID(),
		organizationId: link.organizationId,
		shareLinkId: link.id,
		email: input.email.trim().toLowerCase(),
		userId: person?.userId ?? null,
		name: person?.name ?? null,
		addedByKind: creator.kind,
		addedById: creator.id,
		addedAt: new Date().toISOString(),
		unread: true,
	});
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
		const removed = await removeOsShareLinkInvitee(queryDb(context), {
			organizationId: link.organizationId,
			shareLinkId: link.id,
			inviteeId: input.inviteeId,
		});
		return { removed };
	},
);
