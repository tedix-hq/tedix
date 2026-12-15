import type { SkillRunCostSummary } from "@tedix/api-contract/schemas/cognitive";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore, likeText } from "../../core-store/dialect";
import {
	type NewSkillRun,
	type SkillRunStatus,
	skillRuns as d1SkillRuns,
} from "../../schema/cognitive";
import { toJsonValue } from "../../utils/json";
import {
	skillRunEnvironmentCondition,
	type SkillRunRuntimeEnvironment,
} from "./shared";

export interface UpdateSkillRunFields {
	result?: unknown;
	error?: string | null;
	completedAt?: string | null;
	pausedAt?: string | null;
	workflowInstanceId?: string;
}

export async function updateSkillRunStatus(
	db: DbClient,
	runId: string,
	status: SkillRunStatus,
	fields?: UpdateSkillRunFields,
): Promise<void> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const patch: Partial<NewSkillRun> = { status };

	if (fields?.result !== undefined) patch.result = toJsonValue(fields.result);
	if (fields?.error !== undefined) patch.error = fields.error;
	if (fields?.workflowInstanceId !== undefined) {
		patch.workflowInstanceId = fields.workflowInstanceId;
	}
	if (fields?.pausedAt !== undefined) patch.pausedAt = fields.pausedAt;

	if (fields?.completedAt !== undefined) {
		patch.completedAt = fields.completedAt;
	} else if (
		status === "completed" ||
		status === "failed" ||
		status === "canceled"
	) {
		patch.completedAt = new Date().toISOString();
	}

	if (status === "paused" && fields?.pausedAt === undefined) {
		patch.pausedAt = new Date().toISOString();
	}

	await db.update(skillRuns).set(patch).where(eq(skillRuns.id, runId));
}

/**
 * Permanently retire a terminal Workflow instance before source-keyed revoke
 * cleanup starts. This CAS is the ordering boundary shared with native
 * restart reservation: whichever mutation wins prevents the other from
 * crossing into the engine/artifact side effect.
 *
 * A run may already be retired by operator-abort recovery; revocation still
 * claims it by preserving the earlier tombstone with COALESCE. Legacy rows
 * already carrying a REVOKED marker are intentionally not claimed again.
 */
export async function retireSkillRunForRevocation(
	db: DbClient,
	args: {
		runId: string;
		organizationId: string;
		runtimeEnvironment: SkillRunRuntimeEnvironment;
		expectedExecutionEpoch: number;
		reason?: string | null;
	},
): Promise<boolean> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const now = new Date().toISOString();
	const reason = args.reason?.trim() ?? "";
	const error = reason ? `REVOKED: ${reason}` : "REVOKED";
	const updated = await db
		.update(skillRuns)
		.set({
			workflowRetiredAt: sql`coalesce(${skillRuns.workflowRetiredAt}, ${now})`,
			error,
			result: null,
			costSummary: null,
		})
		.where(
			and(
				eq(skillRuns.id, args.runId),
				eq(skillRuns.organizationId, args.organizationId),
				skillRunEnvironmentCondition(db, args.runtimeEnvironment),
				eq(skillRuns.executionEpoch, args.expectedExecutionEpoch),
				inArray(skillRuns.status, ["completed", "failed", "canceled"]),
				isNull(skillRuns.restartRequestedAt),
				or(
					isNull(skillRuns.error),
					and(
						sql`${skillRuns.error} <> 'REVOKED'`,
						coreStore(db) === "postgres"
							? sql`left(${skillRuns.error}, 8) <> 'REVOKED:'`
							: sql`${skillRuns.error} NOT GLOB 'REVOKED:*'`,
						sql`NOT (${likeText(db, skillRuns.error, "WORKFLOW_ADMISSION_PENDING:%")})`,
						sql`NOT (${likeText(db, skillRuns.error, "WORKFLOW_ADMISSION_CREATE_FAILED:%")})`,
					),
				),
			),
		)
		.returning({ id: skillRuns.id });
	return updated.length > 0;
}

/**
 * Persist the first terminal cost/effort rollup for a run. Guarded on
 * `cost_summary IS NULL` so the first terminal observation wins and
 * concurrent reconcilers stay idempotent. Returns true when this call
 * persisted the summary.
 */
export async function setSkillRunCostSummary(
	db: DbClient,
	runId: string,
	orgId: string,
	runtimeEnvironment: SkillRunRuntimeEnvironment,
	expectedExecutionEpoch: number,
	costSummary: SkillRunCostSummary,
): Promise<boolean> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const updated = await db
		.update(skillRuns)
		.set({ costSummary })
		.where(
			and(
				eq(skillRuns.id, runId),
				eq(skillRuns.organizationId, orgId),
				skillRunEnvironmentCondition(db, runtimeEnvironment),
				eq(skillRuns.executionEpoch, expectedExecutionEpoch),
				inArray(skillRuns.status, ["completed", "failed"]),
				isNull(skillRuns.restartRequestedAt),
				isNull(skillRuns.workflowRetiredAt),
				or(
					isNull(skillRuns.error),
					and(
						sql`${skillRuns.error} <> 'REVOKED'`,
						coreStore(db) === "postgres"
							? sql`left(${skillRuns.error}, 8) <> 'REVOKED:'`
							: sql`${skillRuns.error} NOT GLOB 'REVOKED:*'`,
					),
				),
				isNull(skillRuns.costSummary),
			),
		)
		.returning({ id: skillRuns.id });
	return updated.length > 0;
}
