/**
 * Best-effort effects of completing a rationale record: memory feedback for
 * cited facts, objective gate graduation, approval-fatigue detection, and
 * compiled patterns from repeated successes. None of them may fail the
 * completion. Success-gated effects key on the RESOLVED status, never the claim.
 */

import {
	createOptimizationSignal,
	findOpenOptimizationSignal,
} from "@tedix/db/queries/memory-graph/optimization-signals";
import { EVERYONE_READER } from "@tedix/db/queries/rationale-records/readable-by";
import { listRationaleRecords } from "@tedix/db/queries/rationale-records/list";
import { detectApprovalFatigue } from "@tedix/db/queries/rationale-records/reads";
import type { TediRationaleRecord } from "@tedix/db/schema/rationale-records";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { emitFactFeedbackForOutcome } from "../../services/brain-feedback";
import {
	processGateGraduation,
	resolveEpisodeComplexity,
} from "../../services/mission-os";
import type { BaseContext } from "../orpc";

export async function applyRationaleCompletionEffects(
	context: BaseContext,
	existing: TediRationaleRecord,
	completed: TediRationaleRecord,
	evidence: unknown,
): Promise<void> {
	// Fire-and-forget: emit memory_feedback signals for referenced facts
	try {
		emitFactFeedbackForOutcome(
			context.db,
			{ organizationId: completed.orgId },
			evidence,
			completed.outcomeStatus,
		).catch((err) => {
			if (context.env.ENVIRONMENT === "development") {
				console.warn("[RationaleComplete] memory_feedback emission failed", {
					exception: safeExceptionTopology(err),
				});
			}
		});
	} catch (err) {
		if (context.env.ENVIRONMENT === "development") {
			console.warn(
				"[RationaleComplete] Failed to extract facts from evidence",
				{
					exception: safeExceptionTopology(err),
				},
			);
		}
	}

	// Best effort: process and audit gate graduation for the linked objective.
	try {
		// P5 complexity-weighted graduation (Goodhart guard): derive the
		// episode's mechanical complexity so trivial successes cannot advance
		// the autonomy streak. Derivation failure falls back to streak-only
		// behavior (undefined), never blocks completion.
		let complexityScore: number | undefined;
		if (existing.objectiveId) {
			try {
				complexityScore = await resolveEpisodeComplexity(
					context.db,
					{ tediId: existing.tediId, orgId: existing.orgId },
					completed,
				);
			} catch {
				complexityScore = undefined;
			}
		}
		await processGateGraduation(context.db, completed, complexityScore);
	} catch (err) {
		if (context.env.ENVIRONMENT === "development") {
			console.warn("[RationaleComplete] Gate graduation failed", {
				exception: safeExceptionTopology(err),
			});
		}
	}

	await recordApprovalFatigueSignal(context, existing);

	// Keyed on the RESOLVED status: `unverified` claims never compile patterns.
	if (completed.outcomeStatus === "success") {
		await compileSuccessPattern(context, existing, completed);
	}
}

async function recordApprovalFatigueSignal(
	context: BaseContext,
	record: TediRationaleRecord,
): Promise<void> {
	// Approval fatigue detection — if 20+ consecutive successes
	// with no failures, suggest promoting to autonomous
	try {
		const fatigue = await detectApprovalFatigue(context.db, record.tediId);
		if (!fatigue.fatigueDetected) return;
		const existingSignal = await findOpenOptimizationSignal(context.db, {
			organizationId: record.orgId,
			tediId: record.tediId,
			type: "approval_fatigue",
			domain: "autonomy",
		});
		if (existingSignal) return;
		await createOptimizationSignal(context.db, {
			id: crypto.randomUUID(),
			tediId: record.tediId,
			organizationId: record.orgId,
			type: "approval_fatigue",
			source: "self_detected",
			domain: "autonomy",
			evidence: [
				`consecutiveSuccesses:${fatigue.consecutiveSuccesses}`,
				`windowSize:${fatigue.totalInWindow}`,
			],
			suggestedAction: `This tedi has ${fatigue.consecutiveSuccesses} consecutive successful decisions with no failures. Consider promoting supervised gates to autonomous.`,
			estimatedImpact: 0.9,
			estimatedEffort: 0.1,
			roi: 9.0,
		});
	} catch {
		// Non-critical — fatigue detection is advisory
	}
}

/** Compiled memory: extract a directive from repeated successes in a category. */
async function compileSuccessPattern(
	context: BaseContext,
	existing: TediRationaleRecord,
	completed: TediRationaleRecord,
): Promise<void> {
	try {
		const domain = `rationale:${existing.category}`;

		// Check for existing open compiled_pattern signal to avoid duplicates
		const existingSignal = await findOpenOptimizationSignal(context.db, {
			organizationId: existing.orgId,
			tediId: existing.tediId,
			type: "compiled_pattern",
			domain,
			evidenceIncludes: [`category:${existing.category}`],
		});
		if (existingSignal) return;

		const { data: successRecords, total } = await listRationaleRecords(
			context.db,
			{
				tediId: existing.tediId,
				category: existing.category,
				outcomeStatus: "success",
				limit: 5,
				// The pattern below is read by the whole organization.
				reader: EVERYONE_READER,
			},
		);
		if (total < 3) return;

		// Build compiled directive from successful action summaries
		const actionSummaries = successRecords
			.map((r) => r.action.slice(0, 100))
			.filter((a) => a.length > 0);

		const pattern = actionSummaries.join("; ");
		const directive =
			`[compiled from ${total} successful ${existing.category} decisions] When handling ${existing.category}: ${pattern}`.slice(
				0,
				500,
			);

		await createOptimizationSignal(context.db, {
			id: crypto.randomUUID(),
			tediId: existing.tediId,
			organizationId: existing.orgId,
			type: "compiled_pattern",
			source: "atlas_compilation",
			domain,
			evidence: [
				`category:${existing.category}`,
				`successCount:${total}`,
				`triggerRecordId:${completed.id}`,
			],
			suggestedAction: directive,
			estimatedImpact: 0.9,
			estimatedEffort: 0.1,
			roi: 9.0,
		});

		if (context.env.ENVIRONMENT === "development") {
			console.log(
				`[CompileMemory] Compiled pattern for "${existing.category}" from ${total} successful decisions`,
			);
		}
	} catch (err) {
		if (context.env.ENVIRONMENT === "development") {
			console.warn("[CompileMemory] Pattern compilation failed", {
				exception: safeExceptionTopology(err),
			});
		}
	}
}
