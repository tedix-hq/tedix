/**
 * Guest links for one chat: `os_share_links` rows of resource type `chat`.
 * A link's one session takes the link's own id, so a second browser cannot
 * open it even when both ask at once.
 */

import { and, eq, gt, isNull } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { organizations } from "../schema-pg/tables/access";
import { osShareLinks, osShareSessions } from "../schema-pg/tables/workspaces";

/** Read from the row each time: an owner turning links off applies at once. */
export async function areChatGuestLinksEnabled(
	db: DbQueryClient,
	organizationId: string,
): Promise<boolean> {
	const [row] = await db
		.select({ metadata: organizations.metadata })
		.from(organizations)
		.where(eq(organizations.id, organizationId))
		.limit(1);
	return !!row && row.metadata?.chatGuestLinks !== false;
}

/** The chat's link that still opens, if there is one. */
export async function getLiveChatShareLink(
	db: DbQueryClient,
	params: { organizationId: string; resourceId: string; now: string },
) {
	const [row] = await db
		.select()
		.from(osShareLinks)
		.where(
			and(
				eq(osShareLinks.organizationId, params.organizationId),
				eq(osShareLinks.resourceType, "chat"),
				eq(osShareLinks.resourceId, params.resourceId),
				isNull(osShareLinks.revokedAt),
				gt(osShareLinks.expiresAt, params.now),
			),
		)
		.limit(1);
	return row;
}

export async function hasChatShareSession(
	db: DbQueryClient,
	linkId: string,
): Promise<boolean> {
	const rows = await db
		.select({ id: osShareSessions.id })
		.from(osShareSessions)
		.where(eq(osShareSessions.id, linkId))
		.limit(1);
	return rows.length > 0;
}

/** Undefined when another browser already opened the link. */
export async function claimChatShareSession(
	db: DbQueryClient,
	params: {
		linkId: string;
		sessionTokenHash: string;
		now: string;
		expiresAt: string;
	},
) {
	const [row] = await db
		.insert(osShareSessions)
		.values({
			id: params.linkId,
			shareLinkId: params.linkId,
			sessionTokenHash: params.sessionTokenHash,
			createdAt: params.now,
			lastSeenAt: params.now,
			expiresAt: params.expiresAt,
		})
		.onConflictDoNothing()
		.returning();
	return row;
}
