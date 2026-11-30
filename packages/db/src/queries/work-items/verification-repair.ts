import { and, eq, or, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	jsonParameter,
	jsonRead,
	jsonWrite,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	workAttempts as d1Attempts,
	workEvidence as d1Evidence,
	workEvents as d1Events,
	workItemComments as d1Comments,
	workItemRelations as d1Relations,
	workItems as d1Items,
	type WorkAttempt,
} from "../../schema/work-items";
import { workAdmissions as d1Admissions } from "../../schema/work-factory";
import { lifecycleEventInsert } from "./crud";
import { mainSettlement } from "./dependency-readiness";

import {
	FAILED_LIVE_VERIFICATION_REASON,
	LANDED_VERIFICATION_REASON,
} from "@tedix/api-contract/schemas/work-items";

export function verificationRepairStatements(
	db: DbQueryClient,
	input: {
		attempt: WorkAttempt;
		settleEventId: string;
		now: string;
		summary?: string;
		metadata?: Record<string, JsonValue>;
	},
) {
	const { attempt, now } = input;
	const { orgId, workItemId, id: repairId } = attempt;
	const result = input.metadata?.laneResult;
	if (
		input.metadata?.failureCategory !== "acceptance_failed" ||
		!result ||
		typeof result !== "object" ||
		Array.isArray(result) ||
		result.outcome !== "incomplete" ||
		typeof result.remaining !== "string" ||
		!Array.isArray(result.evidenceRefs)
	)
		return [];
	const evidenceRefs = result.evidenceRefs
		.slice(0, 30)
		.filter((value): value is string => typeof value === "string");
	if (!evidenceRefs.length) return [];

	const items = coreTable(db, d1Items);
	const attempts = coreTable(db, d1Attempts);
	const admissions = coreTable(db, d1Admissions);
	const events = coreTable(db, d1Events);
	const evidence = coreTable(db, d1Evidence);
	const relations = coreTable(db, d1Relations);
	const comments = coreTable(db, d1Comments);
	const finding = result.remaining.slice(0, 1500);
	const repairLink = `/work/items/${repairId}`;
	const originalLink = `/work/items/${workItemId}`;
	const proof = sql`EXISTS (
		SELECT 1 FROM ${evidence}
		WHERE ${evidence.orgId} = ${orgId} AND ${evidence.workItemId} = ${workItemId}
			AND ${evidence.attemptId} = ${repairId} AND ${evidence.kind} = 'test_report'
			AND ${evidence.claimKey} = 'verification'
			AND ${evidence.disposition} IN ('pending', 'accepted')
			AND ${or(anyIds(db, evidence.id, evidenceRefs), anyIds(db, evidence.uri, evidenceRefs))}
	)`;
	const marked = and(
		eq(items.orgId, orgId),
		eq(items.id, workItemId),
		sql`${jsonRead(db, items.metadata, ["verificationRepairId"])} = ${repairId}`,
	);
	return [
		db
			.update(items)
			.set({
				dispatchState: "held",
				metadata: sql`${jsonWrite(
					db,
					jsonWrite(
						db,
						jsonWrite(db, items.metadata, ["verificationRepairId"], repairId),
						["laneDispatch", "reason"],
						FAILED_LIVE_VERIFICATION_REASON,
					),
					["laneDispatch", "note"],
					`Fix Work ${repairLink}. ${finding}`,
				)}`,
				version: sql`${items.version} + 1`,
				updatedAt: now,
			})
			.where(
				and(
					eq(items.orgId, orgId),
					eq(items.id, workItemId),
					eq(items.disposition, "accepted"),
					sql`${jsonRead(db, items.metadata, ["laneDispatch", "reason"])} = ${LANDED_VERIFICATION_REASON}`,
					sql`EXISTS (SELECT 1 FROM ${events} WHERE ${events.id} = ${input.settleEventId})`,
					sql`EXISTS (
				SELECT 1 FROM ${admissions}
				WHERE ${admissions.id} = ${attempt.admissionId}
					AND ${admissions.workItemVersion} = ${items.version}
			)`,
					proof,
				),
			),
		db.insert(items).select(
			db
				.select({
					id: sql<string>`${repairId}`.as("id"),
					orgId: items.orgId,
					title:
						sql<string>`substr('Fix failed verification: ' || ${items.title}, 1, 500)`.as(
							"title",
						),
					description:
						sql<string>`${`Verification failed on Work ${originalLink}. ${finding}\n\n${input.summary?.slice(0, 1500) ?? ""}`}`.as(
							"description",
						),
					workKind: items.workKind,
					disposition: sql<"proposed">`'proposed'`.as("disposition"),
					riskLevel: items.riskLevel,
					priority: items.priority,
					projectId: items.projectId,
					parentWorkItemId: sql<string>`${workItemId}`.as(
						"parent_work_item_id",
					),
					accountableOwnerType: items.accountableOwnerType,
					accountableOwnerId: items.accountableOwnerId,
					admissionSpecRevision: sql<string>`${crypto.randomUUID()}`.as(
						"admission_spec_revision",
					),
					metadata: sql<
						Record<string, JsonValue>
					>`${jsonParameter(db, { source: "verification_failure", verificationAttemptId: attempt.id, evidenceRefs })}`.as(
						"metadata",
					),
					createdAt: sql<string>`${now}`.as("created_at"),
				})
				.from(items)
				.where(marked),
		),
		lifecycleEventInsert(db, {
			orgId,
			workItemId: repairId,
			disposition: "proposed",
			expectedVersion: 1,
			eventType: "work.created",
			actor: { type: "system", id: "lane-verification" },
			occurredAt: now,
			payload: { verificationAttemptId: attempt.id },
		}),
		db.insert(comments).select(
			db
				.select({
					id: sql<string>`${repairId} || ':' || ${relations.toWorkItemId}`.as(
						"id",
					),
					orgId: relations.orgId,
					workItemId: sql<string>`${relations.toWorkItemId}`.as("work_item_id"),
					authorType: sql<"system">`'system'`.as("author_type"),
					authorId: sql<string>`'lane-verification'`.as("author_id"),
					body: sql<string>`${`A prerequisite that landed before verification later failed its live check. Prerequisite ${originalLink}. Fix Work ${repairLink}.`}`.as(
						"body",
					),
					metadata: sql<
						Record<string, JsonValue>
					>`${jsonParameter(db, { verificationAttemptId: attempt.id, repairWorkItemId: repairId })}`.as(
						"metadata",
					),
					createdAt: sql<string>`${now}`.as("created_at"),
				})
				.from(relations)
				.innerJoin(items, eq(items.id, relations.fromWorkItemId))
				.where(
					and(
						marked,
						eq(relations.orgId, orgId),
						eq(relations.relationType, "blocks"),
						sql`EXISTS (
				SELECT 1 FROM ${attempts} dependent
				WHERE dependent.org_id = ${orgId} AND dependent.work_item_id = ${relations.toWorkItemId}
					AND dependent.started_at < ${now}
					AND dependent.started_at >= (
						SELECT landing.finished_at FROM ${attempts} landing
						WHERE landing.org_id = ${orgId} AND landing.work_item_id = ${workItemId}
							AND landing.outcome = 'landed_unverified' AND landing.finished_at IS NOT NULL
							AND ${mainSettlement(db, sql`landing.metadata`)}
							AND COALESCE(${jsonRead(db, sql`landing.metadata`, ["failureCategory"])}, '') <> 'verifier_protocol'
						ORDER BY landing.attempt_number DESC LIMIT 1
					)
			)`,
					),
				),
		),
	];
}
