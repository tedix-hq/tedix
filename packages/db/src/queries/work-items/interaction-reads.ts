/** Read Work interaction requests. */
import { isMemberSubject } from "../member-subject";
import { and, desc, eq, exists, gt, isNull, or, sql } from "drizzle-orm";
import { anyIds, jsonRead } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import { organizationMembers } from "../../schema-pg/tables/access";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import { interactionColumns } from "./interaction-store";

export async function getWorkInteraction(
	db: DbQueryClient,
	p: { orgId: string; interactionId: string },
) {
	return (
		(
			await db
				.select(interactionColumns(db))
				.from(workInteractions)
				.where(
					and(
						eq(workInteractions.orgId, p.orgId),
						eq(workInteractions.id, p.interactionId),
					),
				)
				.limit(1)
		)[0] ?? null
	);
}

/** Several requests in one select; IDs that do not exist in the organization are absent. */
export async function getWorkInteractions(
	db: DbQueryClient,
	p: { orgId: string; interactionIds: string[] },
) {
	const interactionIds = [...new Set(p.interactionIds)];
	if (interactionIds.length === 0) return [];
	return db
		.select(interactionColumns(db))
		.from(workInteractions)
		.where(
			and(
				eq(workInteractions.orgId, p.orgId),
				anyIds(workInteractions.id, interactionIds),
			),
		);
}

/** Canonical state only, including cards that no longer appear in the open inbox. */
export function listWorkInteractionRecipientStates(
	db: DbQueryClient,
	params: { orgId: string; recipientUserId: string; interactionIds: string[] },
) {
	const requests = workInteractions;
	return db
		.select({
			id: requests.id,
			status: requests.status,
			version: requests.version,
			expiresAt: requests.expiresAt,
		})
		.from(requests)
		.where(
			and(
				eq(requests.orgId, params.orgId),
				eq(requests.targetType, "user"),
				eq(requests.targetId, params.recipientUserId),
				// D1 uses that cardinality to seek exact IDs rather than scan the recipient's history.
				anyIds(requests.id, params.interactionIds),
			),
		);
}

/** The latest visible request for a person on a Work card. */
export async function readWorkChatQuestion(
	db: DbQueryClient,
	input: {
		orgId: string;
		workItemId: string;
		privateSubject: string | null;
		now: string;
	},
) {
	const interactions = workInteractions;
	const member = organizationMembers;
	// Older requests name the sign-in subject instead of the Tedix user id.
	const recipient = input.privateSubject
		? exists(
				db
					.select({ id: member.id })
					.from(member)
					.where(
						and(
							eq(member.organizationId, input.orgId),
							isMemberSubject(member.userId, input.privateSubject),
							eq(member.status, "active"),
							or(
								eq(interactions.targetId, member.userId),
								eq(interactions.targetId, input.privateSubject),
							),
						),
					),
			)
		: sql`false`;
	const [request] = await db
		.select({
			id: interactions.id,
			prompt: sql<string | null>`case when ${recipient}
			then ${interactions.prompt} else null end`
				.mapWith(interactions.prompt)
				.as("chat_question"),
		})
		.from(interactions)
		.where(
			and(
				eq(interactions.orgId, input.orgId),
				eq(interactions.workItemId, input.workItemId),
				eq(interactions.targetType, "user"),
				eq(interactions.status, "open"),
				or(
					isNull(interactions.expiresAt),
					gt(interactions.expiresAt, input.now),
				),
				sql`coalesce(${jsonRead(interactions.metadata, ["notification", "state"])},'immediate') NOT IN ('deferred','bundled','suppressed')`,
			),
		)
		.orderBy(desc(interactions.createdAt), desc(interactions.id))
		.limit(1);
	return request ?? null;
}
