import { labelDecisionOutcomes } from "../services/decision-instrumentation";
import { reconcilePersonalAgentOutcomes } from "../services/personal-agent-outbound";
import { runScheduledDecisionGraphBackfill } from "../services/decision-graph-backfill";
import { runAgentDecisionMorningReview } from "../services/agent-decision-morning-review";
import { coreDb } from "@tedix/db/core-store/scope";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	PlatformCronPathError,
	type PlatformCronAffectedRows,
} from "./platform-cron-receipts";

/** Rides the existing maintenance tick; receipt/window uniqueness makes retries harmless. */
export async function runDecisionOutcomeLabeller(
	env: CloudflareEnv,
	scheduledTime: number,
) {
	const db = coreDb(env);
	const now = new Date(scheduledTime);
	const counts: PlatformCronAffectedRows = {};
	const failures: unknown[] = [];

	async function runStep(
		step: string,
		run: () => Promise<PlatformCronAffectedRows>,
	): Promise<void> {
		try {
			Object.assign(counts, await run());
		} catch (error) {
			failures.push(error);
			console.warn(
				JSON.stringify({
					event: "decision_outcome_labeller.step_failed",
					step,
					exception: safeExceptionTopology(error),
				}),
			);
		}
	}

	await runStep("labelDecisionOutcomes", () => labelDecisionOutcomes(db, now));
	await runStep("reconcilePersonalAgentOutcomes", async () => {
		const { recorded } = await reconcilePersonalAgentOutcomes(db, env, now);
		return { personalAgentOutcomes: recorded };
	});
	await runStep("runScheduledDecisionGraphBackfill", () =>
		runScheduledDecisionGraphBackfill(db),
	);
	await runStep("runAgentDecisionMorningReview", () =>
		runAgentDecisionMorningReview(db, now),
	);

	if (failures.length > 0) {
		throw new PlatformCronPathError(
			failures,
			"Decision outcome labeller failed",
			counts,
		);
	}
	return counts;
}
