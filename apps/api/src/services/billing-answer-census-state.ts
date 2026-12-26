/** What the background count of saved billing answers has found so far. */
import type { ProductionReportRow } from "@tedix/api-contract/schemas/production-reports";
import * as z from "zod";

/** Raise the number to count again. */
export const CENSUS_CHECKPOINT = "billing-answer-census:pass-2";

const TrackSchema = z.object({
	cursor: z.string().nullable(),
	/** Pages in a row that failed at this cursor. */
	failures: z.int(),
	done: z.boolean(),
});
export type CensusTrack = z.infer<typeof TrackSchema>;

const StateSchema = z.object({
	/** Where each kind of store is; one that is left out has not begun. */
	tracks: z.record(z.string(), TrackSchema),
	startedAt: z.string(),
	finishedAt: z.string().nullable(),
	/** Whether it began after the last clean-up had finished. */
	closing: z.boolean(),
	/** Counts per store and table, added up over all pages. */
	totals: z.record(z.string(), z.record(z.string(), z.number())),
	/** `<agent>|<conversation>` of chats whose events quote an answer. */
	chats: z.array(z.string()),
});
export type CensusState = z.infer<typeof StateSchema>;

export const firstCensusState = (now: Date, closing: boolean): CensusState => ({
	tracks: {},
	startedAt: now.toISOString(),
	finishedAt: null,
	closing,
	totals: {},
	chats: [],
});

export const parseCensusState = (value: string): CensusState =>
	StateSchema.parse(JSON.parse(value));

const COUNTS = [
	"rows",
	"called",
	"withFigure",
	"quoting",
	"cleaned",
	"failed",
	"skipped",
	"filesRead",
	"storesRead",
	"storesRemoved",
	"storesUnavailable",
	"tablesRead",
	"unreadableObjects",
	"blocksRead",
	"failedBlocks",
] as const;

export function addRows(
	totals: CensusState["totals"],
	rows: readonly ProductionReportRow[],
): CensusState["totals"] {
	const next = { ...totals };
	for (const row of rows) {
		const key = `${row.store}|${row.table ?? ""}`;
		const total = { ...next[key] };
		for (const name of COUNTS)
			if (typeof row[name] === "number")
				total[name] = (total[name] ?? 0) + row[name];
		next[key] = total;
	}
	return next;
}

/** Whether this count took a quoted answer out, so that one more has to follow. */
export const hasCleaned = (state: CensusState): boolean =>
	Object.values(state.totals).some((counts) => (counts.cleaned ?? 0) > 0);

/** One row per store, then one per table with a match or a failure. */
export function censusRows(state: CensusState): ProductionReportRow[] {
	const stores = new Map<string, ProductionReportRow>();
	const tables: ProductionReportRow[] = [];
	for (const [key, counts] of Object.entries(state.totals)) {
		const [store = "", ...name] = key.split("|");
		const table = name.join("|");
		const total = stores.get(store) ?? { store, tables: 0 };
		if (table) total.tables = Number(total.tables) + 1;
		for (const [column, count] of Object.entries(counts))
			total[column] = Number(total[column] ?? 0) + count;
		stores.set(store, total);
		if (table && (counts.rows || counts.failed || counts.skipped))
			tables.push({ store, table, ...counts });
	}
	return [
		{
			store: "count",
			startedAt: state.startedAt,
			finishedAt: state.finishedAt,
			closing: state.closing,
			chats: state.chats.length,
		},
		...Object.entries(state.tracks).map(([track, { done, failures }]) => ({
			store: "count",
			track,
			done,
			failures,
		})),
		...stores.values(),
		...tables
			.sort((a, b) => Number(b.quoting ?? 0) - Number(a.quoting ?? 0))
			.slice(0, 120),
	];
}
