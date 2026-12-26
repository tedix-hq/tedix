/**
 * One-time clean-up of billing answers quoted in saved Work text (Work
 * bb615848). It goes over every table once, counts what is left, and starts
 * again a little later while there is something, such as a row that was being
 * edited.
 */
import type { DbClient } from "@tedix/db/client";
import {
	ANSWER_TABLES,
	withholdQuotedAnswers,
} from "@tedix/db/queries/quoted-billing-answers";
import * as z from "zod";

export const ANSWERS_CHECKPOINT = "quoted-billing-answers:pass-1";
const RETRY_AFTER_MS = 15 * 60_000;

const CountsSchema = z.record(z.string(), z.int());
const StateSchema = z.discriminatedUnion("phase", [
	z.object({
		phase: z.enum(["withhold", "check"]),
		table: z.int(),
		after: z.string(),
		/** Notes saved later lose their figures when they are read. */
		startedAt: z.string(),
		/** Rows changed since the start, or still quoting in the check. */
		changed: CountsSchema,
		left: CountsSchema,
	}),
	z.object({
		phase: z.literal("waiting"),
		until: z.string(),
		changed: CountsSchema,
		left: CountsSchema,
	}),
	z.object({
		phase: z.literal("finished"),
		changed: CountsSchema,
		left: CountsSchema,
	}),
]);
export type AnswersState = z.infer<typeof StateSchema>;

export const firstAnswersState = (now: Date): AnswersState => ({
	phase: "withhold",
	table: 0,
	after: "",
	startedAt: now.toISOString(),
	changed: {},
	left: {},
});

export const parseAnswersState = (value: string): AnswersState =>
	StateSchema.parse(JSON.parse(value));

/** One bounded page, and the state to go on from. */
export async function runAnswersStep(
	db: DbClient,
	state: AnswersState,
	now: Date,
): Promise<AnswersState> {
	if (state.phase === "finished") return state;
	if (state.phase === "waiting")
		return now.toISOString() < state.until
			? state
			: { ...firstAnswersState(now), changed: state.changed };
	const table = ANSWER_TABLES[state.table];
	if (!table) {
		if (state.phase === "withhold")
			return { ...state, phase: "check", table: 0, after: "", left: {} };
		const { changed, left } = state;
		return Object.keys(left).length
			? {
					phase: "waiting",
					until: new Date(now.getTime() + RETRY_AFTER_MS).toISOString(),
					changed,
					left,
				}
			: { phase: "finished", changed, left };
	}
	const countOnly = state.phase === "check";
	const { matched, next } = await withholdQuotedAnswers(
		db,
		table,
		state.after,
		{ now, ...(countOnly && { countBefore: new Date(state.startedAt) }) },
	);
	const add = (counts: Record<string, number>, count: number) =>
		count
			? { ...counts, [table.table]: (counts[table.table] ?? 0) + count }
			: counts;
	return {
		...state,
		...(next === null
			? { table: state.table + 1, after: "" }
			: { after: next }),
		changed: countOnly ? state.changed : add(state.changed, matched),
		left: countOnly ? add(state.left, matched) : state.left,
	};
}
