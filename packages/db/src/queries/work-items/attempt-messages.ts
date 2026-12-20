import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	booleanValue,
	jsonType,
	jsonWrite,
} from "../../core-store/dialect";
import {
	type WorkAttemptMessageKind,
	type WorkAttemptMessageRow,
	type WorkAttemptMessageSenderType,
	workAttemptMessages as d1WorkAttemptMessages,
} from "../../schema/work-attempt-activity";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { ACTIVE_ATTEMPT_STATES, RUN_STOP_HOLD_REASON } from "./factory-state";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import { BEFORE_FIRST_ATTEMPT } from "./attempt-steps";

export interface SendWorkAttemptMessageParams {
	orgId: string;
	workItemId: string;
	attemptId?: string;
	/** Idempotent follow-up feedback must name the exact Attempt. */
	messageId?: string;
	kind: WorkAttemptMessageKind;
	body: string;
	sender: { type: WorkAttemptMessageSenderType; id: string };
	/** A follow-up that stops the agent's current turn instead of waiting for it. */
	interrupt?: boolean;
	at?: string;
}

/**
 * Store a follow-up for an accepted Work Item that has no Attempt yet. The
 * runner receives it with its first step report. Null when the Work Item is
 * not accepted or already has an Attempt.
 */
export async function queueWorkItemFollowUp(
	db: DbQueryClient,
	params: Pick<
		SendWorkAttemptMessageParams,
		"orgId" | "workItemId" | "body" | "sender" | "at"
	>,
): Promise<WorkAttemptMessageRow | null> {
	const workAttemptMessages = coreTable(db, d1WorkAttemptMessages);
	const workItems = coreTable(db, d1WorkItems);
	const [message] = await db
		.insert(workAttemptMessages)
		.select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("message_id"),
					orgId: workItems.orgId,
					workItemId: workItems.id,
					attemptId: sql<string>`${BEFORE_FIRST_ATTEMPT}`.as("attempt_id"),
					kind: sql<WorkAttemptMessageKind>`'follow_up'`.as("message_kind"),
					body: sql<string>`${params.body}`.as("message_body"),
					senderType:
						sql<WorkAttemptMessageSenderType>`${params.sender.type}`.as(
							"sender_type",
						),
					senderId: sql<string>`${params.sender.id}`.as("sender_id"),
					interrupt: booleanValue(db, false).as("interrupt"),
					createdAt: sql<string>`${params.at ?? new Date().toISOString()}`.as(
						"message_created_at",
					),
					deliveredAt: sql<null>`NULL`.as("delivered_at"),
					appliedAt: sql<null>`NULL`.as("applied_at"),
				})
				.from(workItems)
				.where(
					and(
						eq(workItems.id, params.workItemId),
						eq(workItems.orgId, params.orgId),
						eq(workItems.disposition, "accepted"),
						sql`NOT EXISTS (
							SELECT 1 FROM work_attempts first
							WHERE first.work_item_id = ${workItems.id}
							AND first.org_id = ${workItems.orgId}
						)`,
					),
				),
		)
		.returning();
	if (message)
		announceCommittedWorkItemChange(message.orgId, message.workItemId);
	return message ?? null;
}

/** Queue steering on the newest live run. Answers belong to Work Interactions. */
export async function sendWorkAttemptMessage(
	db: DbQueryClient,
	params: SendWorkAttemptMessageParams,
): Promise<WorkAttemptMessageRow | null> {
	const { attemptId, messageId } = params;
	if (messageId !== undefined && (!attemptId || params.kind === "stop"))
		return null;
	const at = params.at ?? new Date().toISOString();
	const id = messageId ?? crypto.randomUUID();
	const interrupt = params.kind === "follow_up" && params.interrupt === true;
	const workAttemptMessages = coreTable(db, d1WorkAttemptMessages);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workItems = coreTable(db, d1WorkItems);
	const live = sql`${workAttempts.outcome} IS NULL
		AND ${inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES)}
		AND ${workAttempts.expiresAt} > ${at}`;
	const insert = db.insert(workAttemptMessages).select(
		db
			.select({
				id: sql<string>`${id}`.as("message_id"),
				orgId: workAttempts.orgId,
				workItemId: workAttempts.workItemId,
				attemptId: workAttempts.id,
				kind: sql<WorkAttemptMessageKind>`${params.kind}`.as("message_kind"),
				body: sql<string>`${params.body}`.as("message_body"),
				senderType: sql<WorkAttemptMessageSenderType>`${params.sender.type}`.as(
					"sender_type",
				),
				senderId: sql<string>`${params.sender.id}`.as("sender_id"),
				interrupt: booleanValue(db, interrupt).as("interrupt"),
				createdAt: sql<string>`${at}`.as("message_created_at"),
				deliveredAt: sql<null>`NULL`.as("delivered_at"),
				appliedAt: sql<null>`NULL`.as("applied_at"),
			})
			.from(workAttempts)
			.innerJoin(
				workItems,
				and(
					eq(workItems.id, workAttempts.workItemId),
					eq(workItems.orgId, workAttempts.orgId),
				),
			)
			.where(
				and(
					eq(workAttempts.orgId, params.orgId),
					eq(workAttempts.workItemId, params.workItemId),
					attemptId ? eq(workAttempts.id, attemptId) : undefined,
					sql`NOT EXISTS (
					SELECT 1 FROM work_attempts successor
					WHERE successor.work_item_id = ${workAttempts.workItemId}
					AND successor.org_id = ${workAttempts.orgId}
					AND successor.attempt_number > ${workAttempts.attemptNumber}
				)`,
					interrupt || params.kind === "stop"
						? sql`(${live} AND NOT EXISTS (
							SELECT 1 FROM ${workAttemptMessages}
							WHERE ${workAttemptMessages.attemptId} = ${workAttempts.id}
							AND ${workAttemptMessages.kind} = 'stop'
						))`
						: live,
				),
			),
	);
	const storeMessage = (
		messageId === undefined
			? insert
			: insert.onConflictDoNothing({ target: workAttemptMessages.id })
	).returning();
	// Hold dispatch when the stop is queued, even if the runner never receives
	// it. The receipt and hold must commit together, without revoking the lease.
	let message: WorkAttemptMessageRow | undefined;
	if (params.kind === "stop") {
		const holdDispatch = db
			.update(workItems)
			.set({
				dispatchState: "held",
				metadata: sql`CASE WHEN ${jsonType(db, workItems.metadata, ["laneDispatch"])} = 'object'
					THEN ${jsonWrite(db, workItems.metadata, ["laneDispatch", "reason"], RUN_STOP_HOLD_REASON)}
					ELSE ${jsonWrite(db, workItems.metadata, ["laneDispatch"], { reason: RUN_STOP_HOLD_REASON })}
				END`,
				updatedAt: at,
				version: sql`${workItems.version} + 1`,
			})
			.where(
				and(
					eq(workItems.orgId, params.orgId),
					eq(workItems.id, params.workItemId),
					eq(workItems.disposition, "accepted"),
					sql`EXISTS (
						SELECT 1 FROM ${workAttemptMessages}
						WHERE ${workAttemptMessages.id} = ${id}
						AND ${workAttemptMessages.orgId} = ${workItems.orgId}
						AND ${workAttemptMessages.workItemId} = ${workItems.id}
						AND ${workAttemptMessages.kind} = 'stop'
					)`,
				),
			);
		[[message]] = await db.batch([storeMessage, holdDispatch]);
	} else {
		[message] = await storeMessage;
	}
	if (message) {
		announceCommittedWorkItemChange(message.orgId, message.workItemId);
		return message;
	}
	if (messageId === undefined || !attemptId) return null;

	// A retry can read the identical receipt after settlement; dispatch authority
	// still belongs to the caller's current Attempt check.
	const [prior] = await db
		.select()
		.from(workAttemptMessages)
		.where(
			and(
				eq(workAttemptMessages.id, messageId),
				eq(workAttemptMessages.orgId, params.orgId),
				eq(workAttemptMessages.workItemId, params.workItemId),
				eq(workAttemptMessages.attemptId, attemptId),
				eq(workAttemptMessages.kind, params.kind),
				eq(workAttemptMessages.body, params.body),
				eq(workAttemptMessages.senderType, params.sender.type),
				eq(workAttemptMessages.senderId, params.sender.id),
				eq(workAttemptMessages.interrupt, interrupt),
			),
		)
		.limit(1);
	return prior ?? null;
}

/** Record a native receipt against its exact Attempt, even after settlement. */
export async function recordWorkAttemptMessageDelivery(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		deliveredIds: string[];
		appliedIds: string[];
		at?: string;
	},
): Promise<void> {
	const ids = [...new Set([...params.deliveredIds, ...params.appliedIds])];
	if (ids.length === 0) return;
	const at = params.at ?? new Date().toISOString();
	const messages = coreTable(db, d1WorkAttemptMessages);
	await db
		.update(messages)
		.set({
			deliveredAt: sql`coalesce(${messages.deliveredAt}, ${at})`,
			appliedAt: sql`case when ${anyIds(db, messages.id, params.appliedIds)}
				then coalesce(${messages.appliedAt}, ${at}) else ${messages.appliedAt} end`,
		})
		.where(
			and(
				eq(messages.orgId, params.orgId),
				eq(messages.workItemId, params.workItemId),
				eq(messages.attemptId, params.attemptId),
				anyIds(db, messages.id, ids),
			),
		);
}
