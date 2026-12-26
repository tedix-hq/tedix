import { coreDb } from "@tedix/db/core-store/scope";
import {
	getPlatformCronCheckpoint,
	putPlatformCronCheckpoint,
} from "@tedix/db/queries/platform-cron-executions/checkpoints";
import {
	FIRST_WITHHOLDING_STATE,
	parseWithholdingState,
	runWithholdingJobStep,
	WITHHOLDING_CHECKPOINT,
} from "../services/billing-figure-withholding";

/** Below the two-minute interval, so ticks do not pile up. */
const TICK_BUDGET_MS = 75_000;

/**
 * Moves billing figures out of saved agent runs, a few pages each tick, until
 * none are left. Remove this job once production reports it done.
 */
export async function withholdSavedBillingFigures(
	env: CloudflareEnv,
): Promise<Record<string, number>> {
	const db = coreDb(env);
	const saved = await getPlatformCronCheckpoint(db, WITHHOLDING_CHECKPOINT);
	let state = saved ? parseWithholdingState(saved) : FIRST_WITHHOLDING_STATE;
	if (state.phase === "finished") return {};
	const totals: Record<string, number> = {};
	const deadline = Date.now() + TICK_BUDGET_MS;
	while (state.phase !== "finished" && Date.now() < deadline) {
		const startedAt = Date.now();
		const step = await runWithholdingJobStep({ env, db }, state, new Date());
		state = step.next;
		await putPlatformCronCheckpoint(
			db,
			WITHHOLDING_CHECKPOINT,
			JSON.stringify(state),
		);
		for (const [name, count] of Object.entries(step.counts))
			if (count) totals[name] = (totals[name] ?? 0) + count;
		if (state.phase === "retry") break;
		// Leave the stores at least as much time for everyone else. The files of
		// skill runs are nearly all object storage, which nobody waits for.
		const { phase } = state.phase === "check" ? state.at : state;
		if (phase !== "skillFiles") await scheduler.wait(Date.now() - startedAt);
	}
	return totals;
}
