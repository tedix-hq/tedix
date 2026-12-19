import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { workAttempts } from "../schema/work-attempts";
import type {
	WorkItemDisposition,
	WorkItemReadiness,
} from "../schema/work-item-enums";
import { workItems } from "../schema/work-items";
import { deriveWorkItemsReadiness } from "./work-items/readiness";
import {
	type ScannedItem,
	type WorkGraphDuplicateCluster,
	clusterDuplicateTitles,
} from "./work-title-similarity";
import {
	type WorkGraphNamingFinding,
	detectNamingIssues,
} from "./work-naming-issues";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Default idle horizon before an accepted specification is flagged. */
const DEFAULT_IDLE_THRESHOLD_DAYS = 14;
/** Default title similarity threshold for near-duplicate clustering. */
const DEFAULT_DUP_THRESHOLD = 0.85;
/** Default cap on items pulled into the (bounded) duplicate/naming scan. */
const DEFAULT_SCAN_CAP = 500;
/** Cap on rows read by idle-work and expired-attempt detectors. */
const DEFAULT_DETECTOR_CAP = 500;

/**
 * Non-terminal dispositions fed into the duplicate + naming scan.
 */
export const NON_TERMINAL_STATUSES: WorkItemDisposition[] = [
	"proposed",
	"accepted",
];

/**
 * Accepted specifications eligible for the idle-work report.
 */
const IDLE_TARGET_DISPOSITIONS: WorkItemDisposition[] = ["accepted"];

/** One accepted WorkSpec whose activity age exceeds the observation horizon. */
export interface WorkGraphIdleAcceptedFinding {
	workItemId: string;
	title: string;
	disposition: WorkItemDisposition;
	readiness: WorkItemReadiness;
	lastActivityAt: string;
	idleDays: number;
	suggestedAction: "review_idle";
}

export interface WorkGraphExpiredAttemptFinding {
	workItemId: string;
	executorType: "tedi" | "external_agent";
	executorId: string;
	executorSessionId: string | null;
	attemptId: string;
	expiresAt: string | null;
	suggestedAction: "flag";
}

export interface WorkGraphHealthReport {
	orgId: string;
	projectId: string | null;
	generatedAt: string;
	idleThresholdDays: number;
	dupThreshold: number;
	scannedCount: number;
	duplicates: WorkGraphDuplicateCluster[];
	idleAccepted: WorkGraphIdleAcceptedFinding[];
	naming: WorkGraphNamingFinding[];
	expiredAttempts: WorkGraphExpiredAttemptFinding[];
	counts: {
		duplicateClusters: number;
		duplicateItems: number;
		idleAccepted: number;
		naming: number;
		expiredAttempts: number;
	};
	truncated: {
		/** The recent-items scan hit `scanCap` — dup/naming coverage is partial. */
		scan: boolean;
		idleAccepted: boolean;
		expiredAttempts: boolean;
	};
}

export interface GetWorkGraphHealthParams {
	orgId: string;
	projectId?: string;
	idleThresholdDays?: number;
	dupThreshold?: number;
	scanCap?: number;
	/** Cap for the expensive idle-readiness and expired-attempt detectors. */
	detectorCap?: number;
	now?: string;
}

// ============================================================================
// Detectors
// ============================================================================

/**
 * Long-idle accepted WorkSpecs. This is an observation, not a business-state
 * transition: disposition remains accepted and readiness is derived by the
 * canonical readiness evaluator. Capped + `truncated` reported.
 */
export async function findIdleAcceptedWorkItems(
	db: DbClient,
	params: {
		orgId: string;
		now: string;
		idleThresholdDays: number;
		projectId?: string;
		limit?: number;
	},
): Promise<{ findings: WorkGraphIdleAcceptedFinding[]; truncated: boolean }> {
	const limit = params.limit ?? DEFAULT_DETECTOR_CAP;
	const nowMs = Date.parse(params.now);
	const cutoff = new Date(
		nowMs - params.idleThresholdDays * DAY_MS,
	).toISOString();
	const conditions = [
		eq(workItems.orgId, params.orgId),
		inArray(workItems.disposition, IDLE_TARGET_DISPOSITIONS),
		lt(sql`coalesce(${workItems.updatedAt}, ${workItems.createdAt})`, cutoff),
	];
	if (params.projectId) {
		conditions.push(eq(workItems.projectId, params.projectId));
	}
	const rows = await db
		.select({
			id: workItems.id,
			title: workItems.title,
			disposition: workItems.disposition,
			createdAt: workItems.createdAt,
			updatedAt: workItems.updatedAt,
		})
		.from(workItems)
		.where(and(...conditions))
		.orderBy(sql`coalesce(${workItems.updatedAt}, ${workItems.createdAt}) asc`)
		.limit(limit + 1);

	const truncated = rows.length > limit;
	const readinessRows = await deriveWorkItemsReadiness(db, {
		orgId: params.orgId,
		workItemIds: rows.slice(0, limit).map((row) => row.id),
		derivedAt: params.now,
	});
	const findings = rows.slice(0, limit).map((row, index) => {
		const lastActivityAt = row.updatedAt ?? row.createdAt;
		const idleDays = Math.max(
			0,
			Math.floor((nowMs - Date.parse(lastActivityAt)) / DAY_MS),
		);
		const readiness = readinessRows[index]!;
		return {
			workItemId: row.id,
			title: row.title,
			disposition: row.disposition,
			readiness: readiness.state,
			lastActivityAt,
			idleDays,
			suggestedAction: "review_idle" as const,
		};
	});
	return { findings, truncated };
}

/**
 * Active attempts whose authoritative expiry has elapsed. The steward only
 * reports them; atomic attempt replacement owns the expiry transition.
 */
export async function findExpiredAttempts(
	db: DbClient,
	params: { orgId: string; now: string; projectId?: string; limit?: number },
): Promise<{ findings: WorkGraphExpiredAttemptFinding[]; truncated: boolean }> {
	const limit = params.limit ?? DEFAULT_DETECTOR_CAP;
	const conditions = [
		eq(workAttempts.orgId, params.orgId),
		inArray(workAttempts.runtimeState, [
			"queued",
			"running",
			"waiting",
			"retrying",
		]),
	];
	if (params.projectId)
		conditions.push(eq(workItems.projectId, params.projectId));
	const attempts = await db
		.select({
			id: workAttempts.id,
			workItemId: workAttempts.workItemId,
			executorType: workAttempts.executorType,
			executorId: workAttempts.executorId,
			executorSessionId: workAttempts.executorSessionId,
			expiresAt: workAttempts.expiresAt,
		})
		.from(workAttempts)
		.innerJoin(
			workItems,
			and(
				eq(workItems.id, workAttempts.workItemId),
				eq(workItems.orgId, params.orgId),
			),
		)
		.where(and(...conditions))
		.orderBy(workAttempts.startedAt)
		.limit(limit + 1);

	const truncated = attempts.length > limit;
	const scoped = attempts.slice(0, limit);
	if (scoped.length === 0) return { findings: [], truncated };

	const findings: WorkGraphExpiredAttemptFinding[] = [];
	for (const attempt of scoped) {
		if (
			attempt.executorType !== "tedi" &&
			attempt.executorType !== "external_agent"
		)
			continue;
		if (attempt.expiresAt && attempt.expiresAt < params.now) {
			findings.push({
				workItemId: attempt.workItemId,
				executorType: attempt.executorType,
				executorId: attempt.executorId,
				executorSessionId: attempt.executorSessionId,
				attemptId: attempt.id,
				expiresAt: attempt.expiresAt,
				suggestedAction: "flag",
			});
		}
	}
	return { findings, truncated };
}

/**
 * Full read-only coherence report over an org's work graph. Every query is
 * windowed/capped for the 10s gateway budget; `truncated` flags a cap hit.
 */
export async function getWorkGraphHealth(
	db: DbClient,
	params: GetWorkGraphHealthParams,
): Promise<WorkGraphHealthReport> {
	const now = params.now ?? new Date().toISOString();
	const idleThresholdDays =
		params.idleThresholdDays ?? DEFAULT_IDLE_THRESHOLD_DAYS;
	const dupThreshold = params.dupThreshold ?? DEFAULT_DUP_THRESHOLD;
	const scanCap = params.scanCap ?? DEFAULT_SCAN_CAP;
	const detectorCap = params.detectorCap ?? DEFAULT_DETECTOR_CAP;

	// One bounded scan of the most-recent non-terminal items feeds BOTH the
	// duplicate clustering and the naming detector.
	const scanConditions = [
		eq(workItems.orgId, params.orgId),
		inArray(workItems.disposition, NON_TERMINAL_STATUSES),
	];
	if (params.projectId) {
		scanConditions.push(eq(workItems.projectId, params.projectId));
	}
	const scanRows = await db
		.select({
			id: workItems.id,
			title: workItems.title,
			workKind: workItems.workKind,
			disposition: workItems.disposition,
			projectId: workItems.projectId,
			parentWorkItemId: workItems.parentWorkItemId,
			createdAt: workItems.createdAt,
			updatedAt: workItems.updatedAt,
		})
		.from(workItems)
		.where(and(...scanConditions))
		.orderBy(desc(workItems.createdAt))
		.limit(scanCap + 1);

	const scanTruncated = scanRows.length > scanCap;
	const scanned: ScannedItem[] = scanRows.slice(0, scanCap);

	const duplicates = clusterDuplicateTitles(scanned, dupThreshold);
	const naming = await detectNamingIssues(db, params.orgId, scanned);
	const idleResult = await findIdleAcceptedWorkItems(db, {
		orgId: params.orgId,
		now,
		idleThresholdDays,
		projectId: params.projectId,
		limit: detectorCap,
	});
	const expiredAttemptResult = await findExpiredAttempts(db, {
		orgId: params.orgId,
		now,
		projectId: params.projectId,
		limit: detectorCap,
	});

	return {
		orgId: params.orgId,
		projectId: params.projectId ?? null,
		generatedAt: now,
		idleThresholdDays,
		dupThreshold,
		scannedCount: scanned.length,
		duplicates,
		idleAccepted: idleResult.findings,
		naming,
		expiredAttempts: expiredAttemptResult.findings,
		counts: {
			duplicateClusters: duplicates.length,
			duplicateItems: duplicates.reduce(
				(sum, cluster) => sum + cluster.duplicateWorkItemIds.length,
				0,
			),
			idleAccepted: idleResult.findings.length,
			naming: naming.length,
			expiredAttempts: expiredAttemptResult.findings.length,
		},
		truncated: {
			scan: scanTruncated,
			idleAccepted: idleResult.truncated,
			expiredAttempts: expiredAttemptResult.truncated,
		},
	};
}
