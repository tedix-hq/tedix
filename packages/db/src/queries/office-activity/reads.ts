import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead, sqliteIndexHint } from "../../core-store/dialect";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { getUserConfig } from "../user-configs";
import {
	workInteractions as schemaWorkInteractions,
	workInteractionResponses as schemaWorkInteractionResponses,
	workInteractionDeliveries as schemaWorkInteractionDeliveries,
} from "../../schema/work-interactions";
import { workAgentSessions as schemaWorkAgentSessions } from "../../schema/work-agent-sessions";
import { workAttempts as schemaWorkAttempts } from "../../schema/work-attempts";
import { workEvents as schemaWorkEvents } from "../../schema/work-events";
import { officeSnapshotKey } from "./snapshot-key";

export async function readOfficeObservations(
	db: DbQueryClient,
	owner: { organizationId: string; userId: string },
) {
	return (await getUserConfig(db, officeSnapshotKey(owner)))?.value.rows ?? [];
}

export async function officeReplyReference(
	db: DbQueryClient,
	owner: { organizationId: string; userId: string; descopeUserId: string },
	input: {
		sessionKey: string;
		host: string;
		requestId?: string;
		responseId?: string;
	},
) {
	const workInteractions = coreTable(db, schemaWorkInteractions);
	const workInteractionResponses = coreTable(
		db,
		schemaWorkInteractionResponses,
	);
	if (!input.requestId || !input.responseId) return null;
	const native = input.sessionKey.replace(new RegExp(`^${input.host}:`), "");
	const [row] = await db
		.select({ workItemId: workInteractions.workItemId })
		.from(workInteractions)
		.innerJoin(
			workInteractionResponses,
			and(
				eq(workInteractionResponses.orgId, workInteractions.orgId),
				eq(workInteractionResponses.interactionId, workInteractions.id),
			),
		)
		.where(
			and(
				eq(workInteractions.orgId, owner.organizationId),
				eq(workInteractions.id, input.requestId),
				eq(workInteractionResponses.id, input.responseId),
				eq(workInteractions.targetType, "user"),
				inArray(workInteractions.targetId, [owner.userId, owner.descopeUserId]),
				eq(workInteractionResponses.responderType, "user"),
				inArray(workInteractionResponses.responderId, [
					owner.userId,
					owner.descopeUserId,
				]),
				sql`${jsonRead(db, workInteractions.metadata, ["sessionId"])} IN (${input.sessionKey}, ${native})`,
				sql`${jsonRead(db, workInteractions.metadata, ["host"])} = ${input.host}`,
			),
		)
		.limit(1);
	return row ?? null;
}

/** Select receipt metadata only; neither answers nor Work summaries leave D1. */
export async function readOfficeCanonicalSources(
	db: DbQueryClient,
	owner: { organizationId: string; userId: string; descopeUserId: string },
	since: string,
) {
	const workInteractions = coreTable(db, schemaWorkInteractions);
	const workInteractionResponses = coreTable(
		db,
		schemaWorkInteractionResponses,
	);
	const workInteractionDeliveries = coreTable(
		db,
		schemaWorkInteractionDeliveries,
	);
	const workAgentSessions = coreTable(db, schemaWorkAgentSessions);
	const workEvents = coreTable(db, schemaWorkEvents);
	const workAttempts = coreTable(db, schemaWorkAttempts);
	const sessionSeparator =
		coreStore(db) === "d1"
			? sql`instr(own_attempt.external_session_key, ':')`
			: sql`strpos(own_attempt.external_session_key, ':')`;
	const sessionHarness =
		coreStore(db) === "d1"
			? sql`substr(own_attempt.external_session_key, 1, ${sessionSeparator} - 1)`
			: sql`split_part(own_attempt.external_session_key, ':', 1)`;
	const replies = await db
		.select({
			responseId: sql<string>`${workInteractionResponses.id}`.as(
				"office_response_id",
			),
			requestId: sql<string>`${workInteractions.id}`.as("office_request_id"),
			workItemId: workInteractions.workItemId,
			sessionKey: sql<
				string | null
			>`${jsonRead(db, workInteractions.metadata, ["sessionId"])}`.as(
				"office_reply_session",
			),
			host: sql<
				string | null
			>`${jsonRead(db, workInteractions.metadata, ["host"])}`.as(
				"office_reply_host",
			),
			savedAt: workInteractionResponses.respondedAt,
			deliveredAt: workInteractionDeliveries.deliveredAt,
			acknowledgedAt: workInteractionDeliveries.acknowledgedAt,
			via: workInteractionDeliveries.deliveredVia,
		})
		.from(workInteractions)
		.innerJoin(
			workInteractionResponses,
			and(
				eq(workInteractionResponses.orgId, workInteractions.orgId),
				eq(workInteractionResponses.interactionId, workInteractions.id),
			),
		)
		.leftJoin(
			workInteractionDeliveries,
			and(
				eq(workInteractionDeliveries.orgId, workInteractionResponses.orgId),
				eq(workInteractionDeliveries.responseId, workInteractionResponses.id),
			),
		)
		.where(
			and(
				eq(workInteractions.orgId, owner.organizationId),
				eq(workInteractions.targetType, "user"),
				inArray(workInteractions.targetId, [owner.userId, owner.descopeUserId]),
				eq(workInteractionResponses.responderType, "user"),
				inArray(workInteractionResponses.responderId, [
					owner.userId,
					owner.descopeUserId,
				]),
				gte(workInteractionResponses.respondedAt, since),
				sql`${jsonRead(db, workInteractions.metadata, ["sessionId"])} IS NOT NULL`,
				sql`COALESCE(${jsonRead(db, workInteractionResponses.metadata, ["delivery"])}, '') <> 'none'`,
			),
		)
		.orderBy(
			desc(workInteractionResponses.respondedAt),
			desc(workInteractionResponses.id),
		)
		.limit(50);
	const events = await db
		.select({
			id: workEvents.id,
			at: workEvents.occurredAt,
			eventType: workEvents.eventType,
			workItemId: workEvents.workItemId,
			attemptId: sql<string | null>`${workAttempts.id}`.as("office_attempt_id"),
			sessionKey: sql<
				string | null
			>`COALESCE(${workEvents.actorSessionId}, ${workAttempts.externalSessionKey})`.as(
				"office_work_session",
			),
			outcome: workAttempts.outcome,
			resultRecorded:
				sql<boolean>`CASE WHEN ${workAttempts.outcome} = 'succeeded' AND ${workAttempts.runtimeState} = 'finished' AND length(trim(COALESCE(${workAttempts.summary}, ''))) > 0 THEN 1 ELSE 0 END`
					.mapWith(Boolean)
					.as("office_result_recorded"),
		})
		.from(workEvents)
		.leftJoin(
			workAttempts,
			and(
				eq(workAttempts.orgId, workEvents.orgId),
				// `+started_at` keeps the lookup on the (org, item) key instead of an
				// org-wide started_at range.
				sql`(${workAttempts.id} = ${workEvents.attemptId} OR (${workEvents.eventType} = 'work.completed' AND ${workEvents.attemptId} IS NULL AND ${workAttempts.id} = (SELECT latest.id FROM ${workAttempts} latest WHERE latest.org_id = ${workEvents.orgId} AND latest.work_item_id = ${workEvents.workItemId} AND ${coreStore(db) === "d1" ? sql`+latest.started_at` : sql`latest.started_at`} <= ${workEvents.occurredAt} ORDER BY latest.attempt_number DESC LIMIT 1)))`,
			),
		)
		.where(
			and(
				eq(workEvents.orgId, owner.organizationId),
				inArray(workEvents.eventType, ["work.completed", "attempt.settled"]),
				gte(workEvents.occurredAt, since),
				// Attempts store `harness:session`; hook-reported sessions store the
				// bare id under their harness.
				sql`EXISTS (SELECT 1 FROM ${workAttempts} own_attempt JOIN ${workAgentSessions} s ON s.organization_id = own_attempt.org_id AND s.user_id = ${owner.userId} AND s.harness = ${sessionHarness} AND s.session_key = substr(own_attempt.external_session_key, ${sessionSeparator} + 1) WHERE own_attempt.org_id = ${owner.organizationId} AND own_attempt.work_item_id = ${workEvents.workItemId} AND ${sessionSeparator} > 0)`,
			),
		)
		// Do not trade the event-type/time range for the org-wide ordering index.
		.orderBy(
			desc(
				coreStore(db) === "d1"
					? sql`${sqliteIndexHint(db, workEvents.occurredAt)}`
					: workEvents.occurredAt,
			),
			desc(workEvents.id),
		)
		.limit(100);
	return { replies, events };
}
