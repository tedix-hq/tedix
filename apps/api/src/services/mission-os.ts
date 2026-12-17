import type { RationaleOutcomeStatus } from "@tedix/api-contract/constants/enums";
import {
	DEFAULT_GATE_MIN_COMPLEXITY,
	type GateConfig,
	parseGateConfig,
} from "@tedix/api-contract/contracts/tedi-objectives";
import type { DbClient } from "@tedix/db/client";
import { countRationaleRunToolEvents } from "@tedix/db/queries/rationale-records";
import {
	readObjectiveGateConfig,
	saveObjectiveGateProgress,
} from "@tedix/db/queries/tedi-objectives";

// =============================================================================
// Gate Graduation — Autonomy promotion logic
// =============================================================================

/**
 * Compute the next gate config after a rationale outcome.
 *
 * Rules:
 * - "always" gate type never auto-promotes
 * - On success: increment streak. If streak >= threshold, promote level.
 * - On failure: reset streak to 0
 * - Promotion path: manual → supervised → autonomous (no further)
 * - Returns the new GateConfig (caller persists it)
 */
/**
 * @param complexityScore - Mechanical episode complexity (P5 scorecard
 *   discipline — Goodhart guard, DataRobot precedent). When provided, a
 *   success below `graduationCriteria.minComplexity` (default
 *   `DEFAULT_GATE_MIN_COMPLEXITY`) is graduation-inert: it neither advances
 *   nor resets the streak, so a tedi cannot farm trivial tasks into
 *   autonomy. Failures always reset regardless of complexity. When absent
 *   (no episode signal derivable), falls back to streak-only behavior.
 */
export function computeGateGraduation(
	gateConfig: GateConfig,
	// Any non-success (including `unverified` — a proof-less success claim)
	// resets the streak and never advances a gate.
	outcomeStatus: RationaleOutcomeStatus,
	complexityScore?: number,
): { newConfig: GateConfig; graduated: boolean } {
	// "always" gate never auto-promotes
	if (gateConfig.gateType === "always") {
		return { newConfig: gateConfig, graduated: false };
	}

	// Complexity floor: a below-floor success freezes the streak (no advance,
	// no reset, no graduation). Checked before every success-counting branch
	// so trivial successes are inert at every autonomy level.
	if (outcomeStatus === "success" && complexityScore !== undefined) {
		const minComplexity =
			gateConfig.graduationCriteria.minComplexity ??
			DEFAULT_GATE_MIN_COMPLEXITY;
		if (complexityScore < minComplexity) {
			return { newConfig: gateConfig, graduated: false };
		}
	}

	// Already at max autonomy — nothing to do
	if (gateConfig.autonomyLevel === "autonomous") {
		// Still track streaks for observability but no promotion
		const newStreak =
			outcomeStatus === "success" ? gateConfig.currentStreak + 1 : 0;
		return {
			newConfig: { ...gateConfig, currentStreak: newStreak },
			graduated: false,
		};
	}

	// Failure or partial: reset streak
	if (outcomeStatus !== "success") {
		return {
			newConfig: { ...gateConfig, currentStreak: 0 },
			graduated: false,
		};
	}

	// Success: increment streak and check graduation
	const newStreak = gateConfig.currentStreak + 1;
	const threshold = gateConfig.graduationCriteria.consecutiveSuccesses;

	if (newStreak >= threshold) {
		const nextLevel =
			gateConfig.autonomyLevel === "manual" ? "supervised" : "autonomous";
		return {
			newConfig: {
				...gateConfig,
				autonomyLevel: nextLevel,
				currentStreak: 0, // Reset streak after graduation
				lastGraduatedAt: new Date().toISOString(),
			},
			graduated: true,
		};
	}

	return {
		newConfig: { ...gateConfig, currentStreak: newStreak },
		graduated: false,
	};
}

/**
 * Process gate graduation for an objective after a rationale record completes.
 *
 * Called from the rationale `complete` procedure. Loads the objective (scoped
 * to `orgId`, so another organization's objective is never read or written),
 * computes graduation, and saves it with an audit event on promotion.
 */
export async function processGateGraduation(
	db: DbClient,
	record: {
		id: string;
		orgId: string;
		objectiveId: string | null;
		outcomeStatus: RationaleOutcomeStatus;
	},
	complexityScore?: number,
): Promise<void> {
	const { objectiveId, orgId } = record;
	if (!objectiveId) return;

	for (;;) {
		const objective = await readObjectiveGateConfig(db, orgId, objectiveId);
		if (!objective) return;

		const currentConfig = parseGateConfig(objective.snapshot);
		const { newConfig, graduated } = computeGateGraduation(
			currentConfig,
			record.outcomeStatus,
			complexityScore,
		);
		if (!graduated && newConfig.currentStreak === currentConfig.currentStreak) {
			return;
		}

		const saved = await saveObjectiveGateProgress(db, {
			orgId,
			id: objectiveId,
			snapshot: objective.snapshot,
			gateConfig: newConfig,
			updatedAt: new Date().toISOString(),
			graduation: graduated
				? {
						rationaleRecordId: record.id,
						previousLevel: currentConfig.autonomyLevel,
					}
				: undefined,
		});
		if (saved) return;
		// Another writer changed the gate; recompute against the new streak.
	}
}

// =============================================================================
// Episode complexity — Goodhart guard input for gate graduation
// (P5 scorecard discipline: complexity-weighted graduation)
// =============================================================================

export interface EpisodeComplexitySignals {
	/** Tool calls executed in the episode (write-time toolCallRefs, or the
	 * runtime-event ledger count for the episode's run). */
	toolCallCount: number;
	/** Episode wall-clock duration (createdAt → completedAt), null if unknown. */
	durationMs: number | null;
	/** Whether the episode is linked to a Work Item (case notion). */
	workItemLinked: boolean;
}

/**
 * Mechanical episode complexity. Formula:
 *
 *   complexity = toolCallCount
 *              + (workItemLinked ? 1 : 0)
 *              + durationPoints            // 0 (<1min), 1 (≥1min), 2 (≥5min)
 *
 * toolCallCount is the primary signal: it is the same "steps" measure the
 * learning curves use, is stamped at write time by the execution-link
 * invariant, and cannot be lowered without also losing the outcome proof.
 * Work-item linkage and duration are secondary corroborators.
 */
export function computeEpisodeComplexity(
	signals: EpisodeComplexitySignals,
): number {
	const durationPoints =
		signals.durationMs === null
			? 0
			: signals.durationMs >= 300_000
				? 2
				: signals.durationMs >= 60_000
					? 1
					: 0;
	return (
		Math.max(0, signals.toolCallCount) +
		(signals.workItemLinked ? 1 : 0) +
		durationPoints
	);
}

/**
 * Derive a completed rationale episode's complexity from the data actually
 * present on the record. Prefers write-time `toolCallRefs`; falls back to
 * counting `tool.completed`/`tool.failed` runtime events for the episode's
 * run (the same fallback `getTaskTypeLearningCurves` uses).
 */
export async function resolveEpisodeComplexity(
	db: DbClient,
	access: { tediId: string; orgId: string },
	record: {
		runId: string | null;
		workItemId: string | null;
		toolCallRefs: string[] | null;
		createdAt: string;
		completedAt: string | null;
	},
): Promise<number> {
	let toolCallCount = record.toolCallRefs?.length ?? 0;
	if (toolCallCount === 0 && record.runId) {
		toolCallCount = await countRationaleRunToolEvents(db, {
			tediId: access.tediId,
			orgId: access.orgId,
			runId: record.runId,
		});
	}
	const completedAtMs = record.completedAt
		? Date.parse(record.completedAt)
		: Number.NaN;
	const createdAtMs = Date.parse(record.createdAt);
	const durationMs =
		Number.isFinite(completedAtMs) && Number.isFinite(createdAtMs)
			? Math.max(0, completedAtMs - createdAtMs)
			: null;
	return computeEpisodeComplexity({
		toolCallCount,
		durationMs,
		workItemLinked: Boolean(record.workItemId),
	});
}
