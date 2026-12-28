/**
 * Work-graph steward — deterministic coherence verifier + repairer for the org
 * `work_items` / `projects` graph.
 *
 * The steward answers "do we need a background workflow that constantly verifies
 * and fixes to keep everyone on track": it detects duplicates, idle accepted
 * specifications, naming defects, and expired attempts. Safe apply mode links
 * duplicate clusters and leaves
 * `steward_flag` comments for everything a human must decide. It NEVER deletes,
 * cancels, or rewrites titles.
 *
 * Everything is deterministic (NO LLM, NO embeddings) and windowed/capped for the
 * 10s D1 gateway budget; `truncated` flags a cap hit. Modeled on the work
 * hierarchy build (88660adfe) and the fact-lifecycle maintenance pattern.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, asc, eq, gt, inArray } from "drizzle-orm";
import type { DbClient } from "../client";
import {
	workItemComments,
	workItemRelations,
	workItems,
} from "../schema-pg/tables/work";
import { addWorkItemRelation } from "./work-items/relations";
import { errorMessage } from "@tedix/worker-kit/error-message";
import {
	NON_TERMINAL_STATUSES,
	type WorkGraphHealthReport,
	getWorkGraphHealth,
} from "./work-graph-health";

/** Default cap on write actions performed per category on an apply run. */
const DEFAULT_ACTION_LIMIT = 200;

export type WorkGraphStewardActionName = "link_duplicates" | "flag";

export interface WorkGraphStewardOutcome {
	applied: boolean;
	report: WorkGraphHealthReport;
	actions: {
		linkedDuplicateClusters: number;
		linkedDuplicateRelations: number;
		flaggedNaming: number;
		flaggedExpiredAttempts: number;
		duplicateComments: number;
	};
	errors: string[];
}

export interface RunWorkGraphStewardParams {
	orgId: string;
	now?: string;
	apply?: boolean;
	projectId?: string;
	idleThresholdDays?: number;
	dupThreshold?: number;
	scanCap?: number;
	actions?: WorkGraphStewardActionName[];
	/** Per-category write cap on an apply run. */
	limit?: number;
}

// ============================================================================
// Actions (gated by `apply`)
// ============================================================================

/**
 * Insert a deterministic-id steward comment, deduped on the primary key so a
 * re-run never double-flags. Returns true only when a NEW row was written.
 */
async function insertStewardComment(
	db: DbClient,
	params: {
		id: string;
		workItemId: string;
		orgId: string;
		body: string;
		metadata: Record<string, JsonValue>;
		createdAt: string;
	},
): Promise<boolean> {
	const rows = await db
		.insert(workItemComments)
		.values({
			id: params.id,
			workItemId: params.workItemId,
			orgId: params.orgId,
			authorType: "system",
			authorId: "work-graph-steward",
			body: params.body,
			metadata: params.metadata,
			createdAt: params.createdAt,
		})
		.onConflictDoNothing()
		.returning({ id: workItemComments.id });
	return rows.length > 0;
}

/** Does a `duplicates` relation from → to already exist? (idempotency guard) */
async function duplicateRelationExists(
	db: DbClient,
	fromWorkItemId: string,
	toWorkItemId: string,
): Promise<boolean> {
	const rows = await db
		.select({ id: workItemRelations.id })
		.from(workItemRelations)
		.where(
			and(
				eq(workItemRelations.fromWorkItemId, fromWorkItemId),
				eq(workItemRelations.toWorkItemId, toWorkItemId),
				eq(workItemRelations.relationType, "duplicates"),
			),
		)
		.limit(1);
	return rows.length > 0;
}

/**
 * Run the steward. `apply=false` (default) is a pure dry-run preview — it returns
 * the report and zeroed action counts, mutating nothing. `apply=true` performs
 * only SAFE, idempotent repairs for the requested `actions`:
 *   - `link_duplicates`: link each cluster's duplicates → its canonical original
 *     with a `duplicates` relation (unique-index deduped) and drop a
 *     `steward_flag` comment. It NEVER cancels a duplicate — that stays a human
 *     call.
 *   - `flag`: leave a `steward_flag` comment on naming findings and expired
 *     attempts.
 * Titles are never rewritten and nothing is deleted. Each category is fail-soft
 * (errors collected, never thrown) and capped at `limit` writes.
 */
export async function runWorkGraphSteward(
	db: DbClient,
	params: RunWorkGraphStewardParams,
): Promise<WorkGraphStewardOutcome> {
	const now = params.now ?? new Date().toISOString();
	const apply = params.apply ?? false;
	const limit = params.limit ?? DEFAULT_ACTION_LIMIT;
	const actions = new Set<WorkGraphStewardActionName>(
		params.actions ?? ["link_duplicates", "flag"],
	);

	const report = await getWorkGraphHealth(db, {
		orgId: params.orgId,
		projectId: params.projectId,
		idleThresholdDays: params.idleThresholdDays,
		dupThreshold: params.dupThreshold,
		scanCap: params.scanCap,
		detectorCap: limit,
		now,
	});

	const outcome: WorkGraphStewardOutcome = {
		applied: apply,
		report,
		actions: {
			linkedDuplicateClusters: 0,
			linkedDuplicateRelations: 0,
			flaggedNaming: 0,
			flaggedExpiredAttempts: 0,
			duplicateComments: 0,
		},
		errors: [],
	};

	if (!apply) return outcome;

	// (b) Link duplicate clusters (safe) — never auto-cancel a duplicate.
	if (actions.has("link_duplicates")) {
		let relationBudget = limit;
		for (const cluster of report.duplicates) {
			if (relationBudget <= 0) break;
			let clusterLinked = false;
			for (const duplicateId of cluster.duplicateWorkItemIds) {
				if (relationBudget <= 0) break;
				try {
					const already = await duplicateRelationExists(
						db,
						duplicateId,
						cluster.canonicalWorkItemId,
					);
					if (!already) {
						await addWorkItemRelation(db, {
							id: crypto.randomUUID(),
							orgId: params.orgId,
							fromWorkItemId: duplicateId,
							toWorkItemId: cluster.canonicalWorkItemId,
							relationType: "duplicates",
							metadata: {
								source: "work-graph-steward",
								method: cluster.method,
							},
							createdAt: now,
						});
						outcome.actions.linkedDuplicateRelations += 1;
						relationBudget -= 1;
						clusterLinked = true;
					}
					const commented = await insertStewardComment(db, {
						id: `${duplicateId}:steward:duplicate_of:${cluster.canonicalWorkItemId}`,
						workItemId: duplicateId,
						orgId: params.orgId,
						body: `Work-graph steward flagged this as a likely duplicate of ${cluster.canonicalWorkItemId} (${cluster.method} title match). Linked as \`duplicates\`; cancellation is a human/operator decision.`,
						metadata: {
							kind: "duplicate",
							canonicalWorkItemId: cluster.canonicalWorkItemId,
							method: cluster.method,
						},
						createdAt: now,
					});
					if (commented) outcome.actions.duplicateComments += 1;
				} catch (error) {
					outcome.errors.push(
						`link_duplicates ${duplicateId}: ${errorMessage(error)}`,
					);
				}
			}
			if (clusterLinked) outcome.actions.linkedDuplicateClusters += 1;
		}
	}

	// (c) Flag naming findings + expired attempts (never mutate disposition).
	if (actions.has("flag")) {
		let flagBudget = limit;
		for (const finding of report.naming) {
			if (flagBudget <= 0) break;
			try {
				const commented = await insertStewardComment(db, {
					id: `${finding.workItemId}:steward:naming:${finding.issue}`,
					workItemId: finding.workItemId,
					orgId: params.orgId,
					body: `Work-graph steward flagged a naming/consistency issue (${finding.issue}): ${finding.detail}`,
					metadata: { kind: "naming", issue: finding.issue },
					createdAt: now,
				});
				if (commented) {
					outcome.actions.flaggedNaming += 1;
					flagBudget -= 1;
				}
			} catch (error) {
				outcome.errors.push(
					`flag_naming ${finding.workItemId}: ${errorMessage(error)}`,
				);
			}
		}
		for (const finding of report.expiredAttempts) {
			if (flagBudget <= 0) break;
			try {
				const commented = await insertStewardComment(db, {
					id: `${finding.workItemId}:steward:expired-attempt:${finding.attemptId}`,
					workItemId: finding.workItemId,
					orgId: params.orgId,
					body: `Work-graph steward flagged an expired attempt held by ${finding.executorType} ${finding.executorId}. This comment records the recovery gap.`,
					metadata: {
						kind: "expired_attempt",
						executorType: finding.executorType,
						executorId: finding.executorId,
						executorSessionId: finding.executorSessionId,
						attemptId: finding.attemptId,
					},
					createdAt: now,
				});
				if (commented) {
					outcome.actions.flaggedExpiredAttempts += 1;
					flagBudget -= 1;
				}
			} catch (error) {
				outcome.errors.push(
					`flag_expired_attempt ${finding.workItemId}: ${errorMessage(error)}`,
				);
			}
		}
	}

	return outcome;
}

/**
 * Distinct org ids that currently hold at least one non-terminal work item —
 * the fleet enumeration the daily steward cron loops over (mirrors the
 * fact-lifecycle sweep's per-org groupBy). Ordered by org id, one page per
 * call; pass the last id of the previous page as `afterOrgId` to continue.
 */
export async function listOrgIdsWithOpenWorkItems(
	db: DbClient,
	params?: { limit?: number; afterOrgId?: string | null },
): Promise<string[]> {
	const rows = await db
		.select({ orgId: workItems.orgId })
		.from(workItems)
		.where(
			and(
				inArray(workItems.disposition, NON_TERMINAL_STATUSES),
				params?.afterOrgId ? gt(workItems.orgId, params.afterOrgId) : undefined,
			),
		)
		.groupBy(workItems.orgId)
		.orderBy(asc(workItems.orgId))
		.limit(params?.limit ?? 100);
	return rows.map((row) => row.orgId);
}
