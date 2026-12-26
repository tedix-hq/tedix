/**
 * Counts saved rows that name a billing read, or quote its answer, in every
 * store there is (Work bb615848). It takes hours of small pages, so a job runs
 * it and `billing_figure_stores` reports the totals. Counts only. Agent events,
 * skill files, chats and graph records that quote an answer lose it on the way.
 *
 * Each kind of store is a track with its own place, so a slow or failing one
 * holds up no other.
 */
import type { BaseContext } from "../rpc/context";
import {
	addRows,
	type CensusState,
	type CensusTrack,
	FILES_TRACK,
} from "./billing-answer-census-state";
import {
	countBillingReadsPage,
	countTracks,
} from "./production-reports-billing-figures";

const PAGE_MS = 12_000;
/** A store that was busy or asleep often answers after this. */
const RETRY_MS = 5_000;
/** After several failures in a row the wait is this many times as long. */
const LONGEST_RETRY = 6;
const pause = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Tracks read at the same time: databases and objects, and ranges of files. */
const CONCURRENCY = 5;
const FILE_CONCURRENCY = 10;
/** `files <store>` of a track `files <store> <range>`. */
const fileStoreOf = (track: string) => track.split(" ", 2).join(" ");

const NEW_TRACK: CensusTrack = { cursor: null, failures: 0, done: false };

/** Reads pages of the open tracks until the deadline. Each page is saved. */
export async function runCensus(
	context: BaseContext,
	state: CensusState,
	deadline: number,
	save: (state: CensusState) => Promise<void>,
): Promise<void> {
	// One write after the other, each with all that is known by then.
	let saving = Promise.resolve();
	const saved = () => (saving = saving.then(() => save(state)));
	/** Kinds of store in the order they are read; chats wait for the events. */
	const { first, last } = countTracks(context);
	const open = (names: readonly string[]) =>
		names.filter((name) => !state.tracks[name]?.done);
	const readAll = async (names: readonly string[], concurrency: number) => {
		const queue = open(names);
		const worker = async () => {
			for (
				let name = queue.shift();
				name && Date.now() < deadline;
				name = queue.shift()
			) {
				const answered = await readPage(context, state, name);
				await saved();
				if (state.tracks[name]!.done) continue;
				if (!answered) {
					const { failures } = state.tracks[name]!;
					const wait = RETRY_MS * Math.min(failures, LONGEST_RETRY);
					await pause(Math.max(0, Math.min(wait, deadline - Date.now())));
				}
				queue.push(name);
			}
		};
		await Promise.all(Array.from({ length: concurrency }, worker));
	};
	const ofFiles = (name: string) => name.startsWith(FILES_TRACK);
	await Promise.all([
		readAll(
			first.filter((name) => !ofFiles(name)),
			CONCURRENCY,
		),
		readAll(first.filter(ofFiles), FILE_CONCURRENCY),
	]);
	if (!open(first).length) await readAll(last, CONCURRENCY);
	if (!open([...first, ...last]).length) {
		state.finishedAt = new Date().toISOString();
		await saved();
	}
}

/** What failed and why: a database wraps its own message in the statement. */
const reasons = (error: unknown) => {
	const text = (value: unknown) =>
		value instanceof Error ? value.message.slice(0, 200) : undefined;
	return {
		error: text(error) ?? "unknown",
		cause: text((error as { cause?: unknown } | null)?.cause),
	};
};

/** One page of a track. A failed page is asked for again, not passed. */
async function readPage(
	context: BaseContext,
	state: CensusState,
	name: string,
): Promise<boolean> {
	const track = state.tracks[name] ?? NEW_TRACK;
	try {
		const page = await countBillingReadsPage(
			{
				context,
				organizationId: "",
				cursor: track.cursor ?? undefined,
				deadline: Date.now() + PAGE_MS,
				now: new Date(state.startedAt),
			},
			name,
			state.chats.map((chat) => {
				const at = chat.indexOf("|");
				return {
					tediId: chat.slice(0, at),
					conversationId: chat.slice(at + 1),
				};
			}),
			state.filesSince[fileStoreOf(name)],
		);
		state.tracks[name] = {
			cursor: page.nextCursor,
			failures: page.busy ? track.failures + 1 : 0,
			done: page.nextCursor === null,
		};
		state.totals = addRows(state.totals, page.rows);
		state.chats = [
			...new Set([
				...state.chats,
				...(page.chats ?? []).map(
					(chat) => `${chat.tediId}|${chat.conversationId}`,
				),
			]),
		];
		return !page.busy;
	} catch (error) {
		console.warn(
			JSON.stringify({
				event: "billing_answer_census.page_failed",
				track: name,
				failures: track.failures + 1,
				...reasons(error),
			}),
		);
		state.tracks[name] = { ...track, failures: track.failures + 1 };
		return false;
	}
}
