import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completedT3MachineThread } from "./integrations/t3-code/t3-threads";
import type { Receipt } from "./lane-receipts";
import { claimSessionArchive } from "./lane-session-archive";
import {
	archiveEndedT3Threads,
	removeRunT3Projects,
} from "./t3-thread-archive";

const itemId = "00000000-0000-4000-8000-000000000001";
const roots = "/home/runner/.tedix/dispatchers";
const turns = [{ marker: "runner turn marker", runId: "run-1" }];

function delivered(directory: string): Receipt {
	return {
		itemId,
		version: 1,
		repo: `${directory}/runs/${itemId}-1/repo`,
		session: "t3:machine",
		oneOffSession: "t3:machine",
		attemptId: "a",
		resultDeliveredFor: "a",
		phase: "settled",
		admissionState: "admitted",
		outcome: "succeeded",
		usageTurns: turns,
	};
}

test("archive requires a uniquely owned, delivered, idle run in this dispatcher's checkout", async () => {
	const directory = `${roots}/own`;
	const row = delivered(directory);
	const machine = { id: "machine", worktreePath: row.repo!, busy: false };
	const archived: string[] = [];
	const run = (receipts: Receipt[], holdsWork = () => false) =>
		archiveEndedT3Threads(
			{
				list: async () => [
					machine,
					{ ...machine, id: "human-in-same-checkout" },
					{ ...machine, id: "earlier-attempt" },
					{ ...machine, id: "another-dispatcher" },
				],
				archive: async (id) => {
					archived.push(id);
					return true;
				},
			},
			{ directory, receipts, holdsWork, refused: new Set(), claim: () => true },
		);

	for (const change of [
		{ resultDeliveredFor: undefined },
		{ resultDeliveredFor: "old-attempt" },
		{ oneOffSession: undefined },
		{ inheritedProviderSession: true },
		{ phase: "running" },
		{ completionPending: true },
	] satisfies Partial<Receipt>[]) {
		expect((await run([{ ...row, ...change }])).archived).toBe(0);
	}
	expect((await run([row, { ...row, version: 2 }])).archived).toBe(0);
	expect((await run([row], () => true)).archived).toBe(0);
	expect(
		await run([
			row,
			{
				...delivered(`${roots}/other`),
				session: "t3:another-dispatcher",
				oneOffSession: "t3:another-dispatcher",
			},
		]),
	).toEqual({ archived: 1, remaining: 0 });
	expect(archived).toEqual(["machine"]);
});

test("preserves pinned, grouped, pending, unanswered, and human-led conversations", () => {
	const state = {
		archived: false,
		status: "completed",
		activeRunId: null,
		latestRunId: "run-1",
		pendingRequestCount: 0,
		pinned: false,
		waitingForInput: false,
		blockedOnThreadWait: false,
		pendingBackgroundTasks: [],
		parentThreadId: null,
		snoozed: false,
	};
	const transcript = [
		{
			role: "user",
			runId: "run-1",
			text: "Do this task\n\nrunner turn marker",
		},
		{ role: "assistant", runId: "run-1", text: "Delivered to Work." },
	];
	expect(completedT3MachineThread(state, transcript, turns)).toBe(true);
	for (const change of [
		{ pinned: true },
		{ group: { id: "area" } },
		{ activeRunId: "run-2" },
		{ pendingRequestCount: 1 },
		{ waitingForInput: true },
		{ blockedOnThreadWait: true },
		{ pendingBackgroundTasks: [{}] },
		{ latestRunId: "run-2" },
	]) {
		expect(
			completedT3MachineThread({ ...state, ...change }, transcript, turns),
		).toBe(false);
	}
	expect(completedT3MachineThread(state, transcript.slice(0, 1), turns)).toBe(
		false,
	);
	expect(
		completedT3MachineThread(
			state,
			[
				...transcript,
				{ role: "user", runId: null, text: "I have a follow-up." },
			],
			turns,
		),
	).toBe(false);
});

test("a stale sweep leaves a restored thread visible and retains its transcript", async () => {
	const directory = await realpath(
		await mkdtemp(join(tmpdir(), "runner-session-archive-")),
	);
	try {
		const row = delivered(directory);
		await writeFile(join(directory, `${itemId}-1.json`), JSON.stringify(row));
		const thread = {
			id: "machine",
			busy: false,
			worktreePath: row.repo!,
			history: ["prompt", "answer"],
		};
		let archived = false;
		const store = {
			list: async () => (archived ? [] : [thread]),
			archive: async (_id: string, _turns: unknown, claim: () => boolean) => {
				if (!claim()) return false;
				archived = true;
				return true;
			},
		};
		const sweep = () =>
			archiveEndedT3Threads(store, {
				directory,
				receipts: [row],
				holdsWork: () => false,
				refused: new Set(),
				claim: () => claimSessionArchive(directory, row, () => false),
			});
		expect((await sweep()).archived).toBe(1);
		expect(await store.list()).toEqual([]);
		archived = false; // The host's manual Restore command.
		expect((await sweep()).archived).toBe(0);
		expect(await store.list()).toEqual([thread]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("the host refuses to remove an ended run folder's project while it still has threads", async () => {
	const directory = `${roots}/own`;
	const workspaceRoot = delivered(directory).repo!;
	const refused = new Set<string>();
	expect(
		await removeRunT3Projects(
			{
				listProjects: async () => [{ id: "has-threads", workspaceRoot }],
				removeProject: async () => {
					throw new Error("Project is not empty");
				},
			},
			{ directory, holdsWork: () => false, refused },
		),
	).toEqual({ removed: 0, remaining: 0 });
	expect([...refused]).toEqual(["has-threads"]);
});
