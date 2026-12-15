import { describe, expect, test } from "bun:test";
import type { Receipt } from "./lane-receipts";
import {
	archiveEndedT3Threads,
	removeRunT3Projects,
} from "./t3-thread-archive";

const root = "/home/runner/.tedix/dispatchers";
const directory = `${root}/own`;
const work = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const run = (n: number) => `${directory}/runs/${work(n)}-1/repo`;
const receipt = (n: number, thread: string, ended: Partial<Receipt>) =>
	({
		itemId: work(n),
		version: 1,
		session: `t3:${thread}`,
		admissionState: "admitted",
		...ended,
	}) as Receipt;
const settled: Partial<Receipt> = {
	phase: "settled",
	attemptId: "a",
	outcome: "succeeded",
};

describe("archiveEndedT3Threads", () => {
	test("archives only threads no run can send to again", async () => {
		const threads = [
			{ id: "settled", worktreePath: run(1), busy: false },
			{ id: "earlier-attempt", worktreePath: run(1), busy: false },
			{ id: "waiting-for-turn", worktreePath: run(2), busy: false },
			{ id: "held-for-retry", worktreePath: run(3), busy: false },
			{ id: "running", worktreePath: run(4), busy: true },
			{ id: "work-preparing", worktreePath: run(5), busy: false },
			{
				id: "gone-elsewhere",
				worktreePath: `${root}/x/runs/f/repo`,
				busy: false,
			},
			{
				id: "kept-elsewhere",
				worktreePath: `${root}/y/runs/g/repo`,
				busy: false,
			},
			{ id: "user-thread", worktreePath: "/home/runner/code", busy: false },
		];
		const archived: string[] = [];
		const result = await archiveEndedT3Threads(
			{
				list: async () => threads,
				archive: async (id) => void archived.push(id),
			},
			{
				directory,
				receipts: [
					receipt(1, "settled", settled),
					// Admitted and between turns: the Attempt still owns the thread.
					receipt(2, "waiting-for-turn", { phase: "running", attemptId: "b" }),
					// Preparation failed before an Attempt; the retry reuses this thread.
					receipt(3, "held-for-retry", { phase: "deferred" }),
					receipt(5, "work-preparing", settled),
				],
				holdsWork: (id) => id === work(5),
				refused: new Set(),
				exists: (path) => path.includes("/y/"),
			},
		);
		expect(archived).toEqual(["settled", "earlier-attempt", "gone-elsewhere"]);
		expect(result).toEqual({ archived: 3, remaining: 0 });
	});

	test("archives a backlog one batch at a time", async () => {
		const archived: string[] = [];
		const refused = new Set<string>();
		const result = await archiveEndedT3Threads(
			{
				list: async () =>
					[1, 2, 3].map((n) => ({
						id: `t${n}`,
						worktreePath: run(n),
						busy: false,
					})),
				archive: async (id) => void archived.push(id),
			},
			{ directory, receipts: [], holdsWork: () => false, refused },
			2,
		);
		expect(archived).toEqual(["t1", "t2"]);
		expect(result).toEqual({ archived: 2, remaining: 1 });
	});

	test("skips a refused thread instead of stalling the backlog on it", async () => {
		const refused = new Set<string>();
		const store = {
			list: async () =>
				[1, 2].map((n) => ({ id: `t${n}`, worktreePath: run(n), busy: false })),
			archive: async (id: string) => {
				if (id === "t1") throw new Error("has running delegated tasks");
			},
		};
		const context = {
			directory,
			receipts: [],
			holdsWork: () => false,
			refused,
		};
		expect(await archiveEndedT3Threads(store, context)).toEqual({
			archived: 1,
			remaining: 0,
		});
		expect([...refused]).toEqual(["t1"]);
	});
});

describe("removeRunT3Projects", () => {
	test("removes only projects rooted in run folders no run uses", async () => {
		const removed: string[] = [];
		const refused = new Set<string>();
		const result = await removeRunT3Projects(
			{
				listProjects: async () => [
					{ id: "ended", workspaceRoot: run(1) },
					{ id: "preparing", workspaceRoot: run(5) },
					{ id: "has-threads", workspaceRoot: run(2) },
					{ id: "gone-elsewhere", workspaceRoot: `${root}/x/runs/f/repo` },
					{ id: "kept-elsewhere", workspaceRoot: `${root}/y/runs/g/repo` },
					{ id: "runner-repo", workspaceRoot: "/home/runner/source" },
				],
				removeProject: async (id) => {
					if (id === "has-threads") throw new Error("Project is not empty");
					removed.push(id);
				},
			},
			{
				directory,
				holdsWork: (id) => id === work(5),
				refused,
				exists: (path) => path.includes("/y/"),
			},
		);
		expect(removed).toEqual(["ended", "gone-elsewhere"]);
		expect([...refused]).toEqual(["has-threads"]);
		expect(result).toEqual({ removed: 2, remaining: 0 });
	});
});
