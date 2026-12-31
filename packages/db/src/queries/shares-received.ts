/**
 * What was shared with one person by name: files, folders and apps through a link that
 * admits only invited people, and whole workspaces. A row's `unread` flag puts
 * it in the person's Inbox until they open it or mark it read.
 */
import { and, desc, eq, exists, gt, isNull, ne, or, sql } from "drizzle-orm";
import { outputFolderName } from "@tedix/api-contract/utils/os-output-folder";
import { anyIds } from "../core-store/pg-sql";
import { announceUnreadChange } from "../core-store/work-change";
import type { DbQueryClient } from "../query-client";
import { organizationMembers } from "../schema-pg/tables/access";
import { osGadgets } from "../schema-pg/tables/os-apps";
import {
	osShareLinkInvitees,
	osShareLinks,
	osWorkspaceCollaborators,
	osWorkspaces,
	workspaceOutputIndex,
} from "../schema-pg/tables/workspaces";
import { isAnyMemberSubject } from "./member-subject";

export interface ShareRecipient {
	organizationId: string;
	/** The person's Tedix user id. */
	userId: string;
	/** Their user id and the id they sign in with. */
	readerIds: readonly string[];
}

/** The person is invited by user id, or by the address of their membership. */
function invitedPerson(db: DbQueryClient, person: ShareRecipient) {
	return and(
		eq(osShareLinkInvitees.organizationId, person.organizationId),
		or(
			anyIds(osShareLinkInvitees.userId, person.readerIds),
			exists(
				db
					.select({ id: organizationMembers.id })
					.from(organizationMembers)
					.where(
						and(
							eq(organizationMembers.organizationId, person.organizationId),
							eq(organizationMembers.userId, person.userId),
							eq(organizationMembers.kind, "human"),
							eq(organizationMembers.status, "active"),
							sql`lower(${organizationMembers.email}) = ${osShareLinkInvitees.email}`,
						),
					),
			),
		),
	);
}

/**
 * Files, folders and apps shared with the person that open right now, newest first. A
 * link that is off, expired, narrowed to someone else or stopped by a private
 * workspace is left out, and so is a file that was archived.
 */
export async function listSharesReceived(
	db: DbQueryClient,
	person: ShareRecipient,
	options: {
		limit: number;
		unreadOnly?: boolean;
		excludeArchivedWorkspaceFiles?: boolean;
	},
) {
	const rows = await db
		.select({
			id: osShareLinkInvitees.id,
			sharedAt: osShareLinkInvitees.addedAt,
			note: osShareLinkInvitees.note,
			sharedByKind: osShareLinkInvitees.addedByKind,
			sharedById: osShareLinkInvitees.addedById,
			unread: osShareLinkInvitees.unread,
			resourceType: osShareLinks.resourceType,
			resourceId: osShareLinks.resourceId,
			folderPath: osShareLinks.folderPath,
			publicId: osShareLinks.publicId,
			role: osShareLinks.role,
			outputTitle: workspaceOutputIndex.title,
			outputKind: workspaceOutputIndex.outputKind,
			gadgetName: osGadgets.name,
		})
		.from(osShareLinkInvitees)
		.innerJoin(
			osShareLinks,
			and(
				eq(osShareLinks.id, osShareLinkInvitees.shareLinkId),
				eq(osShareLinks.access, "invited"),
				isNull(osShareLinks.revokedAt),
				isNull(osShareLinks.disabledAt),
				or(
					isNull(osShareLinks.expiresAt),
					gt(osShareLinks.expiresAt, new Date().toISOString()),
				),
			),
		)
		.leftJoin(
			workspaceOutputIndex,
			and(
				eq(osShareLinks.resourceType, "output"),
				eq(workspaceOutputIndex.organizationId, osShareLinks.organizationId),
				eq(workspaceOutputIndex.outputId, osShareLinks.resourceId),
				eq(workspaceOutputIndex.isCurrent, 1),
				ne(workspaceOutputIndex.status, "archived"),
			),
		)
		.leftJoin(
			osGadgets,
			and(
				eq(osShareLinks.resourceType, "gadget"),
				eq(osGadgets.organizationId, osShareLinks.organizationId),
				eq(osGadgets.id, osShareLinks.resourceId),
				eq(osGadgets.status, "active"),
			),
		)
		.leftJoin(
			osWorkspaces,
			and(
				eq(osWorkspaces.organizationId, osShareLinks.organizationId),
				eq(
					osWorkspaces.id,
					sql`case ${osShareLinks.resourceType}
						when 'folder' then ${osShareLinks.resourceId}
						else coalesce(${workspaceOutputIndex.workspaceId}, ${osGadgets.workspaceId})
					end`,
				),
			),
		)
		.where(
			and(
				invitedPerson(db, person),
				options.unreadOnly ? eq(osShareLinkInvitees.unread, true) : undefined,
				options.excludeArchivedWorkspaceFiles
					? sql`(${osShareLinks.resourceType} <> 'output' or ${osWorkspaces.status} is distinct from 'archived')`
					: undefined,
				sql`case ${osShareLinks.resourceType}
					when 'folder' then ${osWorkspaces.status} = 'active'
					else coalesce(${workspaceOutputIndex.title}, ${osGadgets.name}) is not null
				end`,
				// The rule of `stoppedByPrivateWorkspace` for one file, folder or app.
				sql`(${osWorkspaces.visibility} is distinct from 'private' or ${osShareLinks.standalone} is true)`,
			),
		)
		.orderBy(desc(osShareLinkInvitees.addedAt), desc(osShareLinkInvitees.id))
		.limit(options.limit);
	return rows.flatMap(
		({ outputTitle, outputKind, gadgetName, folderPath, ...row }) =>
			row.publicId &&
			(row.resourceType === "output" ||
				row.resourceType === "gadget" ||
				row.resourceType === "folder")
				? [
						{
							...row,
							publicId: row.publicId,
							resourceType: row.resourceType,
							title: outputTitle ?? gadgetName ?? outputFolderName(folderPath),
							outputKind,
						},
					]
				: [],
	);
}

/** Workspaces the person was added to by name and has not opened or cleared. */
export function listUnreadSharedWorkspaces(
	db: DbQueryClient,
	person: ShareRecipient,
	limit: number,
) {
	return db
		.select({
			workspaceId: osWorkspaceCollaborators.workspaceId,
			userId: osWorkspaceCollaborators.userId,
			title: osWorkspaceCollaborators.cachedTitle,
			sharedAt: osWorkspaceCollaborators.createdAt,
		})
		.from(osWorkspaceCollaborators)
		.where(unreadWorkspace(person))
		.orderBy(desc(osWorkspaceCollaborators.createdAt))
		.limit(limit);
}

function unreadWorkspace(person: ShareRecipient) {
	return and(
		eq(osWorkspaceCollaborators.organizationId, person.organizationId),
		anyIds(osWorkspaceCollaborators.userId, person.readerIds),
		eq(osWorkspaceCollaborators.unread, true),
	);
}

/** Clears every share from the person's Inbox. */
export async function markSharesReceivedRead(
	db: DbQueryClient,
	person: ShareRecipient,
	seen?: {
		links: readonly { id: string; occurredAt: string }[];
		workspaces: readonly { id: string; occurredAt: string }[];
	},
): Promise<void> {
	if (seen && !seen.links.length && !seen.workspaces.length) return;
	await Promise.all([
		seen?.links.length !== 0 &&
			db
				.update(osShareLinkInvitees)
				.set({ unread: false })
				.where(
					and(
						invitedPerson(db, person),
						eq(osShareLinkInvitees.unread, true),
						seen &&
							or(
								...seen.links.map(({ id, occurredAt }) =>
									and(
										eq(osShareLinkInvitees.id, id),
										eq(osShareLinkInvitees.addedAt, occurredAt),
									),
								),
							),
					),
				),
		seen?.workspaces.length !== 0 &&
			db
				.update(osWorkspaceCollaborators)
				.set({ unread: false })
				.where(
					and(
						unreadWorkspace(person),
						seen &&
							or(
								...seen.workspaces.map(({ id, occurredAt }) =>
									and(
										eq(osWorkspaceCollaborators.workspaceId, id),
										eq(osWorkspaceCollaborators.createdAt, occurredAt),
									),
								),
							),
					),
				),
	]);
	announceUnreadChange(person.organizationId, { userId: person.userId });
}

/** The person opened the link, signed in or with a code sent to their address. */
export async function markShareLinkOpened(
	db: DbQueryClient,
	link: { id: string; organizationId: string },
	person: { userId: string | null; email: string | null },
): Promise<void> {
	const [opened] = await db
		.update(osShareLinkInvitees)
		.set({ unread: false })
		.where(
			and(
				eq(osShareLinkInvitees.shareLinkId, link.id),
				eq(osShareLinkInvitees.unread, true),
				or(
					person.userId
						? eq(osShareLinkInvitees.userId, person.userId)
						: undefined,
					person.email
						? eq(osShareLinkInvitees.email, person.email.trim().toLowerCase())
						: undefined,
					sql`false`,
				),
			),
		)
		.returning({ email: osShareLinkInvitees.email });
	if (opened)
		await announceShareRecipient(db, link.organizationId, {
			subject: person.userId,
			email: opened.email,
		});
}

/** Tells the person's open pages that their Inbox changed. */
export async function announceShareRecipient(
	db: DbQueryClient,
	organizationId: string,
	recipient: { subject: string | null; email: string | null },
): Promise<void> {
	const members = await db
		.select({ userId: organizationMembers.userId })
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, organizationId),
				eq(organizationMembers.kind, "human"),
				eq(organizationMembers.status, "active"),
				or(
					recipient.email
						? sql`lower(${organizationMembers.email}) = ${recipient.email.toLowerCase()}`
						: undefined,
					recipient.subject
						? isAnyMemberSubject(organizationMembers.userId, [
								recipient.subject,
							])
						: undefined,
					sql`false`,
				),
			),
		)
		.limit(5);
	for (const { userId } of members)
		if (userId) announceUnreadChange(organizationId, { userId });
}
