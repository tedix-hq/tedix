/** What the background count of saved billing answers has found so far. */
import type { ProductionReportRow } from "@tedix/api-contract/schemas/production-reports";
import * as z from "zod";

/** Raise the number to count again. */
export const CENSUS_CHECKPOINT = "billing-answer-census:pass-6";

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
	/** Per kind of file store: from when files are read; older ones were. */
	filesSince: z.record(z.string(), z.string()).default({}),
});
export type CensusState = z.infer<typeof StateSchema>;

export const firstCensusState = (now: Date, closing: boolean): CensusState => ({
	tracks: {},
	startedAt: now.toISOString(),
	finishedAt: null,
	closing,
	totals: {},
	chats: [],
	filesSince: {},
});

export const FILES_TRACK = "files ";
/** Long Code Mode results; each opens for its own caller during 30 minutes. */
export const SAVED_RESULTS_TRACK = "long tool results";
export const MODEL_LOG_TRACK = "model calls";

const COVERAGE_GAPS = [
	"failed",
	"skipped",
	"packed",
	"storesUnavailable",
	"unreadableObjects",
	"failedBlocks",
	"notCleaned",
] as const;

const hasCoverageGap = (counts: ProductionReportRow): boolean =>
	COVERAGE_GAPS.some((column) => Number(counts[column] ?? 0) > 0);

/** Reaching the final cursor only establishes that the listings were attempted. */
export function censusComplete(
	state: CensusState,
	expectedTracks: readonly string[],
): boolean {
	return (
		state.finishedAt !== null &&
		state.closing &&
		expectedTracks.every(
			(track) => state.tracks[track]?.done && !state.tracks[track].failures,
		) &&
		(!expectedTracks.includes(MODEL_LOG_TRACK) ||
			state.totals[`${MODEL_LOG_TRACK}|`]?.quoting !== undefined) &&
		!Object.values(state.totals).some(hasCoverageGap)
	);
}

/**
 * The count after a finished one. Every file was read then, which takes over
 * an hour, so only files saved since are read again; the others keep their
 * numbers. A cleaned file was saved again and is read again. A store with a
 * file that could not be read or cleaned starts over. Long tool results never
 * change and open for nobody after 30 minutes, so they are counted once.
 */
export function nextCensusState(done: CensusState, now: Date): CensusState {
	const next = firstCensusState(now, true);
	const files = Object.entries(done.totals).filter(([key]) =>
		key.startsWith(FILES_TRACK),
	);
	const storeOf = (key: string) => key.split("|")[0]!;
	const failed = new Set(
		files.flatMap(([key, { failed, notCleaned }]) =>
			failed || notCleaned ? [storeOf(key)] : [],
		),
	);
	for (const [key, counts] of files) {
		if (failed.has(storeOf(key))) continue;
		const { cleaned = 0, ...rest } = counts;
		next.totals[key] = {
			...rest,
			filesRead: (rest.filesRead ?? 0) - cleaned,
			rows: (rest.rows ?? 0) - cleaned,
			quoting: (rest.quoting ?? 0) - cleaned,
		};
		next.filesSince[storeOf(key)] = done.startedAt;
	}
	const results = done.tracks[SAVED_RESULTS_TRACK];
	const resultsKey = `${SAVED_RESULTS_TRACK}|`;
	const counted = done.totals[resultsKey];
	if (results?.done && counted && !counted.failed) {
		next.tracks[SAVED_RESULTS_TRACK] = results;
		next.totals[resultsKey] = counted;
	}
	return next;
}

export const parseCensusState = (value: string): CensusState =>
	StateSchema.parse(JSON.parse(value));

const COUNTS = [
	"rows",
	"called",
	"withFigure",
	"quoting",
	"cleaned",
	"notCleaned",
	"failed",
	"skipped",
	"filesRead",
	"packed",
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
		if (table && (counts.rows || hasCoverageGap(counts)))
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
		...[...stores.values()].map((row) => {
			if (row.store !== MODEL_LOG_TRACK || row.quoting !== undefined)
				return row;
			const { rows: candidateRows, ...store } = row;
			return {
				...store,
				...(candidateRows !== undefined && { candidateRows }),
				quoteCount: "not measured",
			};
		}),
		...tables
			.sort(
				(a, b) =>
					Number(hasCoverageGap(b)) - Number(hasCoverageGap(a)) ||
					Number(b.quoting ?? 0) - Number(a.quoting ?? 0),
			)
			.slice(0, 120),
	];
}
