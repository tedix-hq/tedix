import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, desc, eq, lt, or, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonParameter } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import {
	type WorkEvidence,
	type WorkEvidenceDisposition,
	workEvidence as d1WorkEvidence,
} from "../../schema/work-evidence";
import type { WorkActorType } from "../../schema/work-item-enums";
import type { WorkActor } from "./factory-state";

export function evidenceTables(db: DbQueryClient) {
	return {
		workAttempts: coreTable(db, d1WorkAttempts),
		workEvidence: coreTable(db, d1WorkEvidence),
		workEvents: coreTable(db, d1WorkEvents),
	};
}

export function evidenceEventInsert(
	db: DbQueryClient,
	params: {
		orgId: string;
		evidenceId: string;
		expectedVersion: number;
		disposition: WorkEvidenceDisposition;
		eventType: string;
		actor: WorkActor;
		occurredAt: string;
		payload: Record<string, JsonValue>;
	},
) {
	const { workEvidence, workEvents } = evidenceTables(db);
	return db.insert(workEvents).select(
		db
			.select({
				id: sql<string>`${crypto.randomUUID()}`.as("id"),
				orgId: workEvidence.orgId,
				workItemId: workEvidence.workItemId,
				attemptId: workEvidence.attemptId,
				eventType: sql<string>`${params.eventType}`.as("event_type"),
				actorType: sql<WorkActorType>`${params.actor.type}`.as("actor_type"),
				actorId: sql<string>`${params.actor.id}`.as("actor_id"),
				actorSessionId: sql<
					string | null
				>`${params.actor.sessionId ?? null}`.as("actor_session_id"),
				payload: sql<
					Record<string, JsonValue>
				>`${jsonParameter(db, params.payload)}`.as("payload"),
				occurredAt: sql<string>`${params.occurredAt}`.as("occurred_at"),
			})
			.from(workEvidence)
			.where(
				and(
					eq(workEvidence.orgId, params.orgId),
					eq(workEvidence.id, params.evidenceId),
					eq(workEvidence.version, params.expectedVersion),
					eq(workEvidence.disposition, params.disposition),
				),
			),
	);
}

export interface ListWorkItemEvidenceParams {
	orgId: string;
	workItemId: string;
	attemptId?: string;
	claimKey?: string;
	disposition?: WorkEvidence["disposition"];
	cursor?: { submittedAt: string; id: string };
	limit?: number;
}

export function buildWorkItemEvidencePage(
	db: DbQueryClient,
	params: ListWorkItemEvidenceParams,
	limit: number,
) {
	const { workEvidence } = evidenceTables(db);
	return db
		.select()
		.from(workEvidence)
		.where(
			and(
				eq(workEvidence.orgId, params.orgId),
				eq(workEvidence.workItemId, params.workItemId),
				params.attemptId
					? eq(workEvidence.attemptId, params.attemptId)
					: undefined,
				params.claimKey
					? eq(workEvidence.claimKey, params.claimKey)
					: undefined,
				params.disposition
					? eq(workEvidence.disposition, params.disposition)
					: undefined,
				params.cursor
					? or(
							lt(workEvidence.submittedAt, params.cursor.submittedAt),
							and(
								eq(workEvidence.submittedAt, params.cursor.submittedAt),
								lt(workEvidence.id, params.cursor.id),
							),
						)
					: undefined,
			),
		)
		.orderBy(desc(workEvidence.submittedAt), desc(workEvidence.id))
		.limit(limit + 1);
}

export function workItemEvidencePage(rows: WorkEvidence[], limit: number) {
	const data = rows.slice(0, limit),
		last = data.at(-1);
	return {
		data,
		nextCursor:
			rows.length > limit && last
				? { submittedAt: last.submittedAt, id: last.id }
				: null,
	};
}
