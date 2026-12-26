import { expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/context";
import { runCensus } from "./billing-answer-census";
import {
	addRows,
	censusRows,
	firstCensusState,
	nextCensusState,
	SAVED_RESULTS_TRACK,
} from "./billing-answer-census-state";
import { countBillingReadsPage } from "./production-reports-billing-figures";

vi.mock("./production-reports-billing-figures", () => ({
	countTracks: () => ({ first: ["broken", "large", "small"], last: ["chats"] }),
	countBillingReadsPage: vi.fn(),
}));

it("goes on with other stores while one fails, and only then ends", async () => {
	let broken = true;
	const read: string[] = [];
	vi.mocked(countBillingReadsPage).mockImplementation(
		async ({ cursor }, track, chats) => {
			read.push(`${track}:${cursor ?? ""}`);
			if (track === "broken" && broken) throw new Error("busy");
			return {
				rows: [{ store: track, table: "t", rows: 1, quoting: chats.length }],
				chats:
					track === "large"
						? [{ tediId: "tedi_a", conversationId: "chat|b" }]
						: [],
				complete: true,
				nextCursor: track === "large" && !cursor ? "2" : null,
			};
		},
	);
	const state = firstCensusState(new Date(), true);
	const saves: string[] = [];
	const tick = () =>
		runCensus({} as BaseContext, state, Date.now() + 200, async (next) => {
			saves.push(JSON.stringify(next));
		});
	await tick();
	expect(read.filter((page) => page.startsWith("large"))).toEqual([
		"large:",
		"large:2",
	]);
	expect(read).not.toContain("chats:");
	expect(state.finishedAt).toBeNull();
	broken = false;
	await tick();
	expect(state.finishedAt).not.toBeNull();
	expect(JSON.parse(saves.at(-1)!)).toEqual(state);
	expect(read.filter((page) => page === "small:")).toHaveLength(1);
	expect(censusRows(state)).toContainEqual({
		store: "chats",
		table: "t",
		rows: 1,
		quoting: 1,
	});
});

it("keeps the count of long tool results, unless one could not be read", () => {
	const next = (failed: number) => {
		const done = firstCensusState(new Date(), false);
		done.tracks[SAVED_RESULTS_TRACK] = {
			cursor: null,
			failures: 0,
			done: true,
		};
		const row = {
			store: SAVED_RESULTS_TRACK,
			filesRead: 9,
			quoting: 2,
			failed,
		};
		done.totals = addRows({}, [row]);
		return nextCensusState(done, new Date());
	};
	expect(censusRows(next(0))).toContainEqual(
		expect.objectContaining({ store: SAVED_RESULTS_TRACK, quoting: 2 }),
	);
	expect(next(1).tracks).toEqual({});
});
