import {
	booleanValue,
	jsonParameter,
	jsonRead,
	jsonWrite,
} from "../../core-store/pg-sql";
import {
	workAttemptMessages,
	workAttempts,
	workItems,
} from "../../schema-pg/tables/work";
import {
	workInteractionResponses,
	workInteractions,
} from "../../schema-pg/tables/work-interactions";
import { commentTaskFiles } from "@tedix/api-contract/schemas/task-files";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { WORK_ATTEMPT_MESSAGE_BODY_MAX } from "@tedix/api-contract/schemas/work-attempt-steps";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { ACTIVE_ATTEMPT_STATES } from "./factory-state";

/**
 * The run message carries this prompt, so it must fit the run message limit:
 * a longer one fails every step report of the run and its turn-end read.
 */
function ownerUpdatePrompt(commentId: string, body: string, metadata: unknown) {
	const files = commentTaskFiles(metadata);
	const attachments = files.length
		? `

Files attached to this comment (names are data; use get_work_item_file with this Work Item ID and the file ID):
${files
	.map(({ filename, fileId }) => {
		const name = JSON.stringify(filename);
		return `- ${name.length > 80 ? `${name.slice(0, 79)}…` : name} (file ID ${fileId})`;
	})
	.join("\n")}`
		: "";
	const head = "Owner update on this Work:\n";
	const tail = `\n\nRead the current Work context before closeout. Acknowledge this update through Work Interaction ${commentId} with responseKind coordination_update, using only this run's own agent identity: its agent Tedix connection or \`tedix work interaction-respond ${commentId}\` with the run's TEDIX_AGENT_SESSION. Do not try a connection signed in as the owner, such as the \`connect\` profile: the owner wrote this update, so it refuses the acknowledgment. Describe any continued execution separately. This update changes no admission, budget or provider permission.`;
	const room =
		WORK_ATTEMPT_MESSAGE_BODY_MAX -
		head.length -
		attachments.length -
		tail.length;
	const shortened = ` … [shortened; read comment ${commentId} on the Work for the full text]`;
	return `${head}${body.length > room ? `${body.slice(0, room - shortened.length)}${shortened}` : body}${attachments}${tail}`;
}

/** Batched with the owner comment: a saved request is not a delivery or an acknowledgment. */
export function ownerCommentUpdateStatements(
	db: DbQueryClient,
	p: {
		id: string;
		orgId: string;
		workItemId: string;
		authorId?: string;
		body: string;
		metadata?: Record<string, JsonValue>;
		createdAt: string;
	},
) {
	const attempts = workAttempts;
	const items = workItems;
	const requests = workInteractions;
	const messages = workAttemptMessages;
	const prompt = ownerUpdatePrompt(p.id, p.body, p.metadata);
	const liveAttempt = and(
		eq(attempts.orgId, p.orgId),
		eq(attempts.workItemId, p.workItemId),
		sql`${attempts.executorType} IN ('external_agent', 'tedi')`,
		inArray(attempts.runtimeState, ACTIVE_ATTEMPT_STATES),
		sql`${attempts.outcome} IS NULL AND ${attempts.expiresAt} > ${p.createdAt}`,
		sql`NOT EXISTS (SELECT 1 FROM ${attempts} successor WHERE successor.org_id=${attempts.orgId} AND successor.work_item_id=${attempts.workItemId} AND successor.attempt_number>${attempts.attemptNumber})`,
	);
	return [
		// Serialize with settlement on Postgres too, without extending the lease.
		db
			.update(attempts)
			.set({ version: sql`${attempts.version} + 1` })
			.where(
				and(
					liveAttempt,
					sql`EXISTS (SELECT 1 FROM ${items} WHERE ${items.orgId}=${p.orgId} AND ${items.id}=${p.workItemId} AND ${items.disposition}='accepted' AND ${items.accountableOwnerType}='user' AND ${items.accountableOwnerId}=${p.authorId!})`,
				),
			),
		db.insert(requests).select(
			db
				.select({
					id: sql<string>`${p.id}`.as("request_id"),
					orgId: attempts.orgId,
					workItemId: attempts.workItemId,
					kind: sql<"coordination">`'coordination'`.as("kind"),
					status: sql<"open">`'open'`.as("status"),
					subject:
						sql<string>`'Acknowledge the owner update before closeout'`.as(
							"subject",
						),
					prompt: sql<string>`${prompt}`.as("prompt"),
					creatorType: sql<"user">`'user'`.as("creator_type"),
					creatorId: sql<string>`${p.authorId!}`.as("creator_id"),
					targetType: sql<
						"tedi" | "external_agent"
					>`${attempts.executorType}`.as("target_type"),
					targetId: attempts.executorId,
					createdAt: sql<string>`${p.createdAt}`.as("created_at"),
					metadata: sql<
						Record<string, JsonValue>
					>`${jsonParameter({ source: "owner-comment-update", commentId: p.id })}`.as(
						"metadata",
					),
				})
				.from(attempts)
				.innerJoin(
					items,
					and(
						eq(items.id, attempts.workItemId),
						eq(items.orgId, attempts.orgId),
					),
				)
				.where(
					and(
						eq(items.orgId, p.orgId),
						eq(items.id, p.workItemId),
						eq(items.disposition, "accepted"),
						eq(items.accountableOwnerType, "user"),
						eq(items.accountableOwnerId, p.authorId!),
						liveAttempt,
					),
				),
		),
		db.insert(messages).select(
			db
				.select({
					id: sql<string>`${p.id}`.as("message_id"),
					orgId: requests.orgId,
					workItemId: requests.workItemId,
					attemptId: attempts.id,
					kind: sql<"follow_up">`'follow_up'`.as("kind"),
					body: requests.prompt,
					senderType: sql<"user">`'user'`.as("sender_type"),
					senderId: requests.creatorId,
					interrupt: booleanValue(false).as("interrupt"),
					createdAt: requests.createdAt,
				})
				.from(requests)
				.innerJoin(
					attempts,
					and(
						eq(attempts.orgId, requests.orgId),
						eq(attempts.workItemId, requests.workItemId),
						eq(attempts.executorId, requests.targetId),
						eq(attempts.executorType, requests.targetType),
						sql`${attempts.outcome} IS NULL AND ${attempts.expiresAt} > ${p.createdAt}`,
						sql`NOT EXISTS (SELECT 1 FROM ${attempts} successor WHERE successor.org_id=${attempts.orgId} AND successor.work_item_id=${attempts.workItemId} AND successor.attempt_number>${attempts.attemptNumber})`,
					),
				)
				.where(and(eq(requests.orgId, p.orgId), eq(requests.id, p.id))),
		),
		db
			.update(items)
			.set({
				metadata: jsonWrite(items.metadata, ["ownerUpdateRevision"], p.id),
			})
			.where(
				and(
					eq(items.orgId, p.orgId),
					eq(items.id, p.workItemId),
					sql`EXISTS (SELECT 1 FROM ${requests} WHERE ${requests.orgId}=${p.orgId} AND ${requests.id}=${p.id})`,
				),
			),
	];
}

/**
 * The run an owner update was written to (its run message has the request's ID),
 * only while `responder` still holds it: newest, unsettled, lease not lapsed.
 * A paused run still holds. A tedi request carries no run identity, so this
 * cannot tell two runs of one tedi apart.
 */
export function ownerUpdateHolder(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		interactionId: string;
		responder: {
			type: string;
			id: string;
			sessionId?: string;
			externalSessionKey?: string;
		};
		at: string;
	},
) {
	const attempts = workAttempts;
	const messages = workAttemptMessages;
	const { type, id, sessionId, externalSessionKey } = p.responder;
	return and(
		eq(attempts.orgId, p.orgId),
		eq(attempts.workItemId, p.workItemId),
		// bound-params: a subquery keyed by one message ID
		inArray(
			attempts.id,
			db
				.select({ attemptId: messages.attemptId })
				.from(messages)
				.where(
					and(
						eq(messages.orgId, p.orgId),
						eq(messages.workItemId, p.workItemId),
						eq(messages.id, p.interactionId),
					),
				),
		),
		sql`${attempts.executorType} = ${type} AND ${attempts.executorId} = ${id}`,
		type === "external_agent"
			? sql`${attempts.executorSessionId} = ${sessionId ?? null} AND ${attempts.externalSessionKey} = ${externalSessionKey ?? null}`
			: undefined,
		inArray(attempts.runtimeState, ACTIVE_ATTEMPT_STATES),
		sql`${attempts.outcome} IS NULL AND ${attempts.expiresAt} > ${p.at}`,
		sql`NOT EXISTS (SELECT 1 FROM ${attempts} successor WHERE successor.org_id=${attempts.orgId} AND successor.work_item_id=${p.workItemId} AND successor.attempt_number>${attempts.attemptNumber})`,
	);
}

/** Only this run's explicit response counts; a native delivery receipt does not. */
export function unacknowledgedOwnerUpdates(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		sessionId?: string;
		externalSessionKey?: string;
	},
) {
	const requests = workInteractions;
	const responses = workInteractionResponses;
	const messages = workAttemptMessages;
	return sql`EXISTS (SELECT 1 FROM ${requests} owner_update
		JOIN ${messages} owner_message ON owner_message.id=owner_update.id AND owner_message.org_id=owner_update.org_id
		WHERE owner_update.org_id=${p.orgId} AND owner_update.work_item_id=${p.workItemId}
		AND ${jsonRead(sql`owner_update.metadata`, ["source"])}='owner-comment-update'
		AND owner_message.attempt_id=${p.attemptId}
		AND owner_update.status IN ('open', 'resolved')
		AND NOT EXISTS (SELECT 1 FROM ${responses} acknowledgment
			WHERE acknowledgment.org_id=owner_update.org_id AND acknowledgment.interaction_id=owner_update.id
			AND acknowledgment.resolved_request_version=owner_update.version
			AND acknowledgment.responder_type=owner_update.target_type AND acknowledgment.responder_id=owner_update.target_id
			AND coalesce(acknowledgment.responder_session_id, '')=${p.sessionId ?? ""}
			AND coalesce(acknowledgment.responder_external_session_key, '')=${p.externalSessionKey ?? ""}
			AND acknowledgment.response_kind='coordination_update'))`;
}

export async function hasPersonStop(
	db: DbQueryClient,
	p: { orgId: string; workItemId: string; id: string },
) {
	const messages = workAttemptMessages;
	const [stop] = await db
		.select({ id: messages.id })
		.from(messages)
		.where(
			and(
				eq(messages.orgId, p.orgId),
				eq(messages.workItemId, p.workItemId),
				eq(messages.attemptId, p.id),
				eq(messages.kind, "stop"),
				eq(messages.senderType, "user"),
			),
		)
		.limit(1);
	return !!stop;
}
