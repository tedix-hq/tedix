import { expect, setSystemTime, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completedT3MachineThread } from "./integrations/t3-code/t3-threads";
import type { Receipt } from "./lane-receipts";
import { claimSessionArchive } from "./lane-session-archive";
import {
	archiveEndedT3Threads,
	T3_ARCHIVE_RETRY_MS,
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
	await run([
		row,
		{
			...delivered(`${roots}/other`),
			session: "t3:another-dispatcher",
			oneOffSession: "t3:another-dispatcher",
		},
	]);
	expect(archived).toEqual(["machine"]);
});

test("a refused thread is archived once by a later sweep, never while pinned, active or held", async () => {
	const directory = `${roots}/own`;
	const row = delivered(directory);
	const thread = { worktreePath: row.repo!, busy: false, pinned: false };
	const heldItem = "00000000-0000-4000-8000-000000000002";
	const held: Receipt = {
		...row,
		itemId: heldItem,
		repo: `${directory}/runs/${heldItem}-1/repo`,
		session: "t3:held",
		oneOffSession: "t3:held",
	};
	const delegating = new Set(["machine", "late"]);
	let lateListed = false;
	const asked: string[] = [];
	const archived = new Set<string>();
	const refused = new Set<string>();
	const sweep = () =>
		archiveEndedT3Threads(
			{
				list: async () =>
					[
						{ ...thread, id: "machine" },
						{ ...thread, id: "pinned", pinned: true },
						{ ...thread, id: "active", busy: true },
						{ ...thread, id: "held", worktreePath: held.repo! },
						...(lateListed ? [{ ...thread, id: "late" }] : []),
					].filter(({ id }) => !archived.has(id)),
				archive: async (id) => {
					asked.push(id);
					if (delegating.has(id)) throw new Error("Thread is busy");
					archived.add(id);
					return true;
				},
			},
			{
				directory,
				receipts: [
					row,
					{ ...row, session: "t3:pinned", oneOffSession: "t3:pinned" },
					{ ...row, session: "t3:active", oneOffSession: "t3:active" },
					held,
					{ ...row, session: "t3:late", oneOffSession: "t3:late" },
				],
				holdsWork: (id) => id === heldItem,
				refused,
				claim: () => true,
			},
		);
	const start = Date.now();
	try {
		setSystemTime(start);
		expect((await sweep()).archived).toBe(0);
		delegating.delete("machine");
		setSystemTime(start + T3_ARCHIVE_RETRY_MS - 1);
		lateListed = true;
		expect((await sweep()).archived).toBe(0);
		expect(asked).toEqual(["machine", "late"]);
		delegating.clear();
		setSystemTime(start + T3_ARCHIVE_RETRY_MS);
		expect((await sweep()).archived).toBe(1);
		expect((await sweep()).archived).toBe(0);
		expect(asked).toEqual(["machine", "late", "machine"]);
		setSystemTime(start + 2 * T3_ARCHIVE_RETRY_MS - 1);
		expect((await sweep()).archived).toBe(1);
		expect(asked).toEqual(["machine", "late", "machine", "late"]);
	} finally {
		setSystemTime();
	}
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

test("a stale sweep cannot claim a restored thread a second time", async () => {
	const directory = await realpath(
		await mkdtemp(join(tmpdir(), "runner-session-archive-")),
	);
	try {
		const row = delivered(directory);
		await writeFile(join(directory, `${itemId}-1.json`), JSON.stringify(row));
		const store = {
			// The host lists the thread again after a manual restore.
			list: async () => [
				{ id: "machine", busy: false, worktreePath: row.repo! },
			],
			archive: async (_id: string, _turns: unknown, claim: () => boolean) =>
				claim(),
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
		expect((await sweep()).archived).toBe(0);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
