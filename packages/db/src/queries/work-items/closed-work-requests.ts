import { anyIds, jsonParameter } from "../../core-store/pg-sql";
import { workItemComments, workItems } from "../../schema-pg/tables/work";
import {
	workInteractionResponses,
	workInteractions,
} from "../../schema-pg/tables/work-interactions";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { type WorkInteraction } from "../../schema/work-interactions";
import { batchNonEmpty } from "../../utils/batch";
import type { WorkDueRow } from "../work-due";
import { interactionColumns } from "./interaction-store";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { outlivesClosedWork } from "@tedix/api-contract/utils/request-outlives-work";
import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, type SQL, sql } from "drizzle-orm";

export const requestReplied = sql<boolean>`EXISTS (SELECT 1 FROM ${workInteractionResponses} WHERE ${workInteractionResponses.orgId}=${workInteractions.orgId} AND ${workInteractionResponses.interactionId}=${workInteractions.id})`;

export const closedWorkReason = (replied: boolean) =>
	`Its Work is completed or cancelled. ${replied ? "It had replies but no final answer." : "Nobody answered it."}`;

/** Record on the Work why a request closed; written only when `closed` holds. */
export function closedRequestNote(
	db: DbQueryClient,
	p: {
		row: Pick<WorkInteraction, "id" | "orgId" | "workItemId" | "subject">;
		reason: string;
		metadata: Record<string, JsonValue>;
		now: string;
		closed: SQL | undefined;
	},
) {
	return db.insert(workItemComments).select(
		db
			.select({
				id: sql<string>`${crypto.randomUUID()}`.as("id"),
				workItemId: sql<string>`${p.row.workItemId}`.as("workItemId"),
				orgId: sql<string>`${p.row.orgId}`.as("orgId"),
				authorType: sql<string>`'system'`.as("authorType"),
				authorId: sql<string>`'tedix'`.as("authorId"),
				body: sql<string>`${`Closed obsolete request: ${p.row.subject}. ${p.reason}`}`.as(
					"body",
				),
				metadata:
					sql<string>`${jsonParameter({ source: "interaction-expiry", requestId: p.row.id, ...p.metadata })}`.as(
						"metadata",
					),
				createdAt: sql<string>`${p.now}`.as("createdAt"),
			})
			.from(workInteractions)
			.where(
				and(
					eq(workInteractions.orgId, p.row.orgId),
					eq(workInteractions.id, p.row.id),
					p.closed,
				),
			),
	);
}

/** A captured agent turn is private to its session; its subject stays off the Work. */
export const notesClosedRequest = (row: WorkInteraction) =>
	Boolean(row.workItemId) &&
	row.metadata.schema !== "tedix.decision-capture.v1";

/**
 * Expire the open requests of Work that just closed. A request is expired, not
 * answered or cancelled: nobody decided it. A due date or snooze set while the
 * Work was open no longer holds it. Status updates keep their own window.
 */
export async function closeRequestsOfClosedWork(
	db: DbQueryClient,
	due: Pick<WorkDueRow, "orgId" | "objectId">[],
	now: string,
) {
	const workByOrg = new Map<string, string[]>();
	for (const { orgId, objectId } of due)
		workByOrg.set(orgId, [...(workByOrg.get(orgId) ?? []), objectId]);
	let closed = 0;
	let kept = 0;
	for (const [orgId, workIds] of workByOrg) {
		const open = and(
			eq(workInteractions.orgId, orgId),
			anyIds(workInteractions.workItemId, workIds),
			eq(workInteractions.status, "open"),
			sql`${workInteractions.kind} IN ('question','input','handoff')`,
			sql`EXISTS (SELECT 1 FROM ${workItems} WHERE ${workItems.orgId}=${workInteractions.orgId} AND ${workItems.id}=${workInteractions.workItemId} AND ${workItems.disposition} IN ('completed','cancelled'))`,
		);
		const rows = await db
			.select({
				...interactionColumns(db),
				replied: requestReplied.as("request_replied"),
			})
			.from(workInteractions)
			.where(open);
		const statements: BatchItem<"sqlite">[] = [];
		const updates: number[] = [];
		for (const row of rows) {
			if (outlivesClosedWork(row)) {
				kept++;
				continue;
			}
			const fence = crypto.randomUUID();
			updates.push(statements.length);
			statements.push(
				db
					.update(workInteractions)
					.set({
						status: "expired",
						expiredAt: now,
						resolutionFence: fence,
						version: sql`${workInteractions.version}+1`,
					})
					.where(
						and(
							open,
							eq(workInteractions.id, row.id),
							eq(workInteractions.version, row.version),
						),
					)
					.returning({ workItemId: workInteractions.workItemId }),
			);
			if (notesClosedRequest(row))
				statements.push(
					closedRequestNote(db, {
						row,
						reason: closedWorkReason(row.replied),
						metadata: { cause: "work_closed", answered: false },
						now,
						closed: eq(workInteractions.resolutionFence, fence),
					}),
				);
		}
		if (!statements.length) continue;
		const results = (await db.batch(batchNonEmpty(statements))) as unknown[];
		const changed = updates.flatMap(
			(index) => results[index] as { workItemId: string }[],
		);
		closed += changed.length;
		for (const id of new Set(changed.map((row) => row.workItemId)))
			announceCommittedWorkItemChange(orgId, id);
	}
	return { closed, kept };
}
