import type { DbClient } from "@tedix/db/client";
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
import { createContext } from "../rpc/context";
import { runCensus } from "../services/billing-answer-census";
import { countTracks } from "../services/production-reports-billing-figures";
import {
	CENSUS_CHECKPOINT,
	censusRows,
	type CensusState,
	firstCensusState,
	hasCleaned,
	nextCensusState,
	parseCensusState,
} from "../services/billing-answer-census-state";
import {
	ANSWERS_CHECKPOINT,
	firstAnswersState,
	parseAnswersState,
	runAnswersStep,
} from "../services/quoted-billing-answers";

/** Below the two-minute interval, so ticks do not pile up. */
const TICK_BUDGET_MS = 90_000;

/** The part of a tick that goes to Work text until it holds no answer. */
const ANSWERS_BUDGET_MS = 25_000;

async function withholdQuotedAnswersOnce(
	db: DbClient,
): Promise<Record<string, number>> {
	const saved = await getPlatformCronCheckpoint(db, ANSWERS_CHECKPOINT);
	let state = saved ? parseAnswersState(saved) : firstAnswersState(new Date());
	const before = state.changed;
	const deadline = Date.now() + ANSWERS_BUDGET_MS;
	while (Date.now() < deadline) {
		const next = await runAnswersStep(db, state, new Date());
		if (next === state) break;
		state = next;
		await putPlatformCronCheckpoint(
			db,
			ANSWERS_CHECKPOINT,
			JSON.stringify(state),
		);
	}
	return Object.fromEntries(
		Object.entries(state.changed).flatMap(([table, count]) =>
			count > (before[table] ?? 0)
				? [[`core:${table}:answers`, count - (before[table] ?? 0)]]
				: [],
		),
	);
}

async function countSavedAnswers(
	env: CloudflareEnv,
	db: DbClient,
	deadline: number,
	/** Nothing is left to clean: counts go on until one finds nothing either. */
	cleaned: boolean,
): Promise<void> {
	const saved = await getPlatformCronCheckpoint(db, CENSUS_CHECKPOINT);
	let state = saved
		? parseCensusState(saved)
		: firstCensusState(new Date(), cleaned);
	const save = (next: CensusState) =>
		putPlatformCronCheckpoint(db, CENSUS_CHECKPOINT, JSON.stringify(next));
	// The check found something: rows change again under, or after, this count.
	if (!cleaned && state.closing) {
		state.closing = false;
		await save(state);
	}
	const context = createContext(
		new Request("https://api.internal/billing-answer-census"),
		env,
	);
	if (state.finishedAt) {
		if (!cleaned) return;
		if (!state.closing || hasCleaned(state))
			state = nextCensusState(state, new Date());
		else {
			const { first } = countTracks(context);
			if (first.every((name) => state.tracks[name]?.done)) return;
			// A kind of store added since is counted on its own.
			state.finishedAt = null;
		}
	}
	await runCensus(context, state, deadline, save);
	const rows = censusRows(state);
	console.info(
		JSON.stringify({
			event: "billing_answer_census.tick",
			closing: state.closing,
			finishedAt: state.finishedAt,
			open: rows.flatMap(({ track, done }) => (track && !done ? [track] : [])),
			read: Object.fromEntries(
				rows.flatMap(({ store, table, filesRead, storesRead }) =>
					table || !(filesRead ?? storesRead)
						? []
						: [[store, filesRead ?? storesRead]],
				),
			),
		}),
	);
}

/**
 * Moves billing figures out of saved agent runs, a few pages each tick, until
 * none are left. Remove this job once production reports it done.
 */
export async function withholdSavedBillingFigures(
	env: CloudflareEnv,
): Promise<Record<string, number>> {
	const db = coreDb(env);
	const deadline = Date.now() + TICK_BUDGET_MS;
	const [answersState, state] = await Promise.all([
		getPlatformCronCheckpoint(db, ANSWERS_CHECKPOINT),
		getPlatformCronCheckpoint(db, WITHHOLDING_CHECKPOINT),
	]);
	// Its check only reads, so the count need not wait for that.
	const phase = state && parseWithholdingState(state).phase;
	const cleaned =
		answersState !== null &&
		parseAnswersState(answersState).phase === "finished" &&
		(phase === "check" || phase === "finished");
	const [totals] = await Promise.all([
		withholdFigures(env, db, deadline),
		countSavedAnswers(env, db, deadline, cleaned),
	]);
	return totals;
}

async function withholdFigures(
	env: CloudflareEnv,
	db: DbClient,
	deadline: number,
): Promise<Record<string, number>> {
	const totals = await withholdQuotedAnswersOnce(db);
	const saved = await getPlatformCronCheckpoint(db, WITHHOLDING_CHECKPOINT);
	let state = saved ? parseWithholdingState(saved) : FIRST_WITHHOLDING_STATE;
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
		// Leave the stores at least as much time for everyone else. Files are
		// nearly all object storage, which nobody waits for.
		const { phase } = state.phase === "check" ? state.at : state;
		if (phase !== "skillFiles" && phase !== "files")
			await scheduler.wait(Date.now() - startedAt);
	}
	return totals;
}
