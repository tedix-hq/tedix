/**
 * Requests for access: a member of the organization asks for a private
 * workspace, for more access to it, or to be invited to a link. Only the
 * person who decides sees a request, and only while it still means something.
 */
import { and, desc, eq, or, sql, type SQL } from "drizzle-orm";
import { anyIds } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import { osGadgets } from "../schema-pg/tables/os-apps";
import {
	osAccessRequests,
	osShareLinks,
	osWorkspaces,
	workspaceOutputIndex,
} from "../schema-pg/tables/workspaces";

type NewRequest = Pick<
	typeof osAccessRequests.$inferInsert,
	| "organizationId"
	| "resourceType"
	| "resourceId"
	| "role"
	| "requesterUserId"
	| "deciderUserId"
>;

/** Opens the request, or returns the one that is open already. */
export async function openAccessRequest(
	db: DbQueryClient,
	request: NewRequest,
): Promise<{ askedAt: string; isNew: boolean }> {
	const [created] = await db
		.insert(osAccessRequests)
		.values({
			...request,
			id: crypto.randomUUID(),
			createdAt: new Date().toISOString(),
		})
		.onConflictDoUpdate({
			target: [
				osAccessRequests.organizationId,
				osAccessRequests.resourceType,
				osAccessRequests.resourceId,
				osAccessRequests.requesterUserId,
			],
			targetWhere: sql`${osAccessRequests.status} = 'open'`,
			set: { role: request.role, deciderUserId: request.deciderUserId },
		})
		.returning({
			askedAt: osAccessRequests.createdAt,
			isNew: sql<boolean>`xmax = 0`.as("is_new"),
		});
	return created!;
}

function requestRows(
	db: DbQueryClient,
	organizationId: string,
	where: SQL | undefined,
	limit: number,
) {
	return db
		.select({
			id: osAccessRequests.id,
			resourceType: osAccessRequests.resourceType,
			resourceId: osAccessRequests.resourceId,
			role: osAccessRequests.role,
			requesterUserId: osAccessRequests.requesterUserId,
			status: osAccessRequests.status,
			askedAt: osAccessRequests.createdAt,
			answeredAt: osAccessRequests.answeredAt,
			workspaceName: sql<string | null>`${osWorkspaces.name}`.as(
				"workspace_name",
			),
			publicId: osShareLinks.publicId,
			folderPath: osShareLinks.folderPath,
			outputTitle: workspaceOutputIndex.title,
			gadgetName: sql<string | null>`${osGadgets.name}`.as("gadget_name"),
		})
		.from(osAccessRequests)
		.leftJoin(
			osShareLinks,
			and(
				eq(osAccessRequests.resourceType, "share"),
				eq(osShareLinks.organizationId, organizationId),
				eq(osShareLinks.id, osAccessRequests.resourceId),
				sql`${osShareLinks.revokedAt} is null`,
			),
		)
		.leftJoin(
			workspaceOutputIndex,
			and(
				eq(osShareLinks.resourceType, "output"),
				eq(workspaceOutputIndex.organizationId, organizationId),
				eq(workspaceOutputIndex.outputId, osShareLinks.resourceId),
				eq(workspaceOutputIndex.isCurrent, 1),
			),
		)
		.leftJoin(
			osGadgets,
			and(
				eq(osShareLinks.resourceType, "gadget"),
				eq(osGadgets.organizationId, organizationId),
				eq(osGadgets.id, osShareLinks.resourceId),
			),
		)
		.leftJoin(
			osWorkspaces,
			and(
				eq(osWorkspaces.organizationId, organizationId),
				eq(
					osWorkspaces.id,
					sql`case ${osAccessRequests.resourceType}
						when 'workspace' then ${osAccessRequests.resourceId}
						else coalesce(${workspaceOutputIndex.workspaceId}, ${osGadgets.workspaceId}, case ${osShareLinks.resourceType} when 'folder' then ${osShareLinks.resourceId} end)
					end`,
				),
			),
		)
		.where(
			and(
				eq(osAccessRequests.organizationId, organizationId),
				sql`case ${osAccessRequests.resourceType}
					when 'workspace' then ${osWorkspaces.status} = 'active'
					else ${osShareLinks.id} is not null
				end`,
				where,
			),
		)
		.orderBy(desc(osAccessRequests.createdAt), desc(osAccessRequests.id))
		.limit(limit);
}

export type AccessRequestRow = Awaited<ReturnType<typeof requestRows>>[number];

/**
 * Open requests this person decides. A private workspace may have a new owner
 * since the request was sent, so its owner of now decides.
 */
export function listAccessRequestsToDecide(
	db: DbQueryClient,
	person: { organizationId: string; readerIds: readonly string[] },
	options: { limit: number; id?: string },
) {
	return requestRows(
		db,
		person.organizationId,
		and(
			eq(osAccessRequests.status, "open"),
			options.id ? eq(osAccessRequests.id, options.id) : undefined,
			anyIds(
				sql`case when ${osWorkspaces.visibility} = 'private'
					then ${osWorkspaces.ownerUserId}
					else ${osAccessRequests.deciderUserId} end`,
				person.readerIds,
			),
		),
		options.limit,
	);
}

/** Answers to the person's own requests that they have not seen. */
export function listUnreadAccessAnswers(
	db: DbQueryClient,
	person: { organizationId: string; readerIds: readonly string[] },
	limit: number,
) {
	return requestRows(
		db,
		person.organizationId,
		and(
			anyIds(osAccessRequests.requesterUserId, person.readerIds),
			sql`${osAccessRequests.unread}`,
		),
		limit,
	);
}

export async function markAccessAnswersRead(
	db: DbQueryClient,
	person: { organizationId: string; readerIds: readonly string[] },
	seen?: readonly { id: string; occurredAt: string }[],
): Promise<void> {
	if (seen?.length === 0) return;
	await db
		.update(osAccessRequests)
		.set({ unread: false })
		.where(
			and(
				eq(osAccessRequests.organizationId, person.organizationId),
				anyIds(osAccessRequests.requesterUserId, person.readerIds),
				sql`${osAccessRequests.unread}`,
				seen &&
					or(
						...seen.map(({ id, occurredAt }) =>
							and(
								eq(osAccessRequests.id, id),
								sql`coalesce(${osAccessRequests.answeredAt}, ${osAccessRequests.createdAt}) = ${occurredAt}`,
							),
						),
					),
			),
		);
}

/**
 * Moves a request from one status to another. False when someone else moved it
 * first, so two answers never both count.
 */
export async function moveAccessRequest(
	db: DbQueryClient,
	params: {
		organizationId: string;
		id: string;
		from: AccessRequestRow["status"];
		to: AccessRequestRow["status"];
		/** Whether the answer appears in the Inbox of the person who asked. */
		tell: boolean;
	},
): Promise<boolean> {
	const moved = await db
		.update(osAccessRequests)
		.set({
			status: params.to,
			answeredAt: params.to === "open" ? null : new Date().toISOString(),
			unread: params.tell,
		})
		.where(
			and(
				eq(osAccessRequests.organizationId, params.organizationId),
				eq(osAccessRequests.id, params.id),
				eq(osAccessRequests.status, params.from),
			),
		)
		.returning({ id: osAccessRequests.id });
	return moved.length > 0;
}
