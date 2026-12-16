import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Receipt } from "./lane-receipts";
import { gitOutput } from "./lane-git";
import {
	archiveEndedT3Threads,
	deleteAgedT3Threads,
	pruneArchivedT3Checkpoints,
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

test("one sweep removes loose and packed checkpoint refs only for archived ended runs", async () => {
	const repo = await mkdtemp(join(tmpdir(), "runner-checkpoints-"));
	const namespace = "refs/t3/orchestration-v2/checkpoints/";
	const newlyArchived = "MGUxNDMwNWE0Zjc4N2JkNTczZTgyY2U3MmIwYTg5Yzg";
	const alreadyArchived = "ZTYzYWIyMWNkNWVlNzIxNWEwNmEzOTNjZDU5NjE0M2M";
	const keep = [
		"NTQ0MGE4NTdiYjBkMmU5MmU4NTE2M2Y2Mjg3Y2U1Yjc", // busy
		"NTZkYjEzMzc5MTM2Njk5YjZjYzE2MjFjYWQ0OTQ3M2E", // live receipt
		"OTg1ZTM2MTVlOGM5YjBmZTgxMTI3MjIyZDEwY2EyY2Q", // preparing Work
		"NGFlYTRkYWI0ZWI1MDdjNmE2ZTBlMmNjMDUyZjM3MWQ", // archive refused
		"MDJiOTJjZjdjZDgwNWI5MmQxNzgwYThmOTZiZWU1ZTQ", // outside the runner
	].map((scope) => `${namespace}${scope}/ordinal/0`);
	try {
		await gitOutput(repo, ["init", "--quiet"]);
		await gitOutput(repo, [
			"-c",
			"user.name=Runner Test",
			"-c",
			"user.email=runner@example.com",
			"-c",
			"core.hooksPath=/dev/null",
			"commit",
			"--allow-empty",
			"--no-gpg-sign",
			"-m",
			"Checkpoint fixture",
		]);
		for (const ref of [`${namespace}${alreadyArchived}/ordinal/0`, ...keep])
			await gitOutput(repo, ["update-ref", ref, "HEAD"]);
		await gitOutput(repo, ["pack-refs", "--all", "--prune"]);
		for (const ordinal of [0, 1])
			await gitOutput(repo, [
				"update-ref",
				`${namespace}${newlyArchived}/ordinal/${ordinal}`,
				"HEAD",
			]);

		const fresh = { id: "new:archived", worktreePath: run(1), busy: false };
		const archived = [
			{ id: "already-archived", worktreePath: run(2), busy: false },
			{ id: "busy", worktreePath: run(3), busy: true },
			{ id: "live", worktreePath: run(4), busy: false },
			{ id: "held", worktreePath: run(5), busy: false },
			{ id: "user", worktreePath: "/home/runner/code", busy: false },
		];
		const store = {
			list: async (view?: "archived") =>
				view === "archived"
					? archived
					: [fresh, { id: "unarchived", worktreePath: run(6), busy: false }],
			archive: async (id: string) => {
				if (id !== fresh.id) throw new Error("has delegated tasks");
				archived.push(fresh);
			},
		};
		const context = {
			directory,
			holdsWork: (id: string) => id === work(5),
			receipts: [receipt(4, "live", { phase: "running", attemptId: "b" })],
			refused: new Set<string>(),
		};
		await archiveEndedT3Threads(store, context);
		expect(await pruneArchivedT3Checkpoints(repo, store, context)).toBe(3);
		expect(
			await gitOutput(repo, ["for-each-ref", "--format=%(refname)", namespace]),
		).toBe(keep.sort().join("\n"));
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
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

describe("deleteAgedT3Threads", () => {
	test("deletes only ended runs' threads archived longer ago than the retention", async () => {
		const now = Date.parse("2026-12-16T12:00:00Z");
		const day = 24 * 60 * 60_000;
		const at = (daysAgo: number) => new Date(now - daysAgo * day).toISOString();
		const deleted: string[] = [];
		const result = await deleteAgedT3Threads(
			{
				list: async () => [
					{ id: "old", worktreePath: run(1), busy: false, archivedAt: at(4) },
					{
						id: "recent",
						worktreePath: run(1),
						busy: false,
						archivedAt: at(1),
					},
					{ id: "held", worktreePath: run(2), busy: false, archivedAt: at(9) },
					{
						id: "user-thread",
						worktreePath: "/home/runner/code",
						busy: false,
						archivedAt: at(9),
					},
				],
				delete: async (id) => void deleted.push(id),
			},
			{
				directory,
				receipts: [],
				holdsWork: (id) => id === work(2),
				refused: new Set(),
			},
			{ now },
		);
		expect(deleted).toEqual(["old"]);
		expect(result).toEqual({ deleted: 1, remaining: 0 });
	});
});
