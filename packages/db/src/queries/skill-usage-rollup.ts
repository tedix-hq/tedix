import { and, eq, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import {
	type SkillEntry,
	skillEntries as d1SkillEntries,
} from "../schema/cognitive";
import {
	isSkillLifecyclePromotion,
	skillEvalGateCondition,
} from "./skill-eval-gates";
import { loadSkillUsageSignals } from "./skill-failure-signals";
import {
	countConsecutiveRecentFailures,
	nextSkillLifecycleState,
} from "./skill-lifecycle-rules";
import { paceLayerForLifecycle } from "./skill-pace-layer";
import { insertActivatedSkillSchedule } from "./skill-schedules/lifecycle";
import type { RecordSkillUsageEventInput } from "./skill-usage";

/** Update the skill only after its usage event insert wins the unique slot. */
export async function rollUpSkillUsage(
	db: DbClient,
	input: RecordSkillUsageEventInput,
	event: {
		runId: string;
		now: string;
		durationMs: number | null;
		promotionEligible: boolean;
	},
): Promise<void> {
	const { runId, now, durationMs, promotionEligible } = event;
	const skillEntries = coreTable(db, d1SkillEntries);
	// Atomic counter roll — no read-modify-write races between recorders.
	const updatedRows = await db
		.update(skillEntries)
		.set({
			successCount: sql`${skillEntries.successCount} + ${input.success ? 1 : 0}`,
			failureCount: sql`${skillEntries.failureCount} + ${input.success ? 0 : 1}`,
			lastUsedAt: now,
			updatedAt: now,
		})
		.where(eq(skillEntries.id, input.skillId))
		.returning();
	const updated = updatedRows[0];
	if (!updated) return;

	const patch: Partial<SkillEntry> = {};
	// Compute advancement/demotion from the usage ledger, including this event.
	const signals = await loadSkillUsageSignals(
		db,
		input.organizationId,
		input.skillId,
	);
	const advance = nextSkillLifecycleState({
		current: updated.lifecycleState,
		success: input.success,
		promotionEligible,
		verifiedSuccessCount: signals.verifiedSuccessCount,
		recentOutcomes: signals.recentOutcomes,
	});
	if (advance.state !== updated.lifecycleState) {
		patch.lifecycleState = advance.state;
		patch.paceLayer = paceLayerForLifecycle(advance.state);
	}
	if (advance.flagForReview && !updated.reviewFlaggedAt) {
		patch.reviewFlaggedAt = now;
		patch.reviewFlagReason = `${updated.lifecycleState === "crystallized" ? "crystallized skill recorded a failure" : "skill recorded consecutive failures"} (run ${runId})${
			input.error ? `: ${input.error.slice(0, 200)}` : ""
		}`;
	}
	if (input.success && durationMs != null && updated.successCount > 0) {
		const prevTotal = (updated.avgDurationMs ?? 0) * (updated.successCount - 1);
		patch.avgDurationMs = Math.round(
			(prevTotal + durationMs) / updated.successCount,
		);
	}
	if (Object.keys(patch).length === 0) return;

	// A concurrent lifecycle write (such as archiving) must win. On a CAS
	// miss, the next recorded usage will recompute from the current state.
	const lifecycleWhere = and(
		eq(skillEntries.id, input.skillId),
		eq(skillEntries.organizationId, input.organizationId),
		updated.lifecycleState == null
			? isNull(skillEntries.lifecycleState)
			: eq(skillEntries.lifecycleState, updated.lifecycleState),
	);
	const promotionLayer =
		patch.lifecycleState &&
		isSkillLifecyclePromotion(updated.lifecycleState, patch.lifecycleState)
			? paceLayerForLifecycle(patch.lifecycleState)
			: undefined;
	const applied = await db
		.update(skillEntries)
		.set(patch)
		.where(
			and(
				lifecycleWhere,
				promotionLayer
					? and(
							eq(skillEntries.revision, updated.revision),
							skillEvalGateCondition(db, promotionLayer),
						)
					: undefined,
			),
		)
		.returning({ id: skillEntries.id });
	// Missing eval evidence blocks lifecycle advancement, not usage telemetry.
	if (
		applied.length === 0 &&
		promotionLayer &&
		patch.avgDurationMs !== undefined
	) {
		await db
			.update(skillEntries)
			.set({ avgDurationMs: patch.avgDurationMs })
			.where(and(lifecycleWhere, eq(skillEntries.revision, updated.revision)));
	}
	// Activation by verified runs starts the skill's declared schedule.
	if (
		applied.length > 0 &&
		patch.lifecycleState === "active" &&
		(updated.lifecycleState ?? "draft") === "draft"
	) {
		await insertActivatedSkillSchedule(db, updated);
	}
	// Consecutive failures need attention even though the skill stays on.
	// A notice failure must not discard the recorded run.
	if (
		applied.length > 0 &&
		advance.flagForReview &&
		updated.lifecycleState !== "crystallized" &&
		!updated.reviewFlaggedAt
	) {
		try {
			const { raiseSkillStoppedNotice } = await import("./skill-stop-notice");
			const notice = await raiseSkillStoppedNotice(db, {
				organizationId: input.organizationId,
				skillId: input.skillId,
				cause: {
					kind: "failed_runs",
					failedRuns: countConsecutiveRecentFailures(signals.recentOutcomes),
					lastError: input.error ?? null,
				},
				runId: input.source === "workflow_run" ? runId : null,
				now,
			});
			if (
				!notice.raised &&
				(notice.reason === "no_owner" || notice.reason === "no_work_context")
			)
				console.warn("[skill-usage] skill stopped with nobody to tell", {
					skillId: input.skillId,
					reason: notice.reason,
				});
		} catch (error) {
			console.warn("[skill-usage] skill-stopped notice not filed", {
				skillId: input.skillId,
				error: error instanceof Error ? error.name : "unknown",
			});
		}
	}
}
