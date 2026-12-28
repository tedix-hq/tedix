import { expect, it, spyOn } from "bun:test";
import type { FlowContext } from "./flow-context";
import { watchRun } from "./flow-status";

/** Watch a run on an injected clock; each poll takes `pollMs` to answer. */
async function watch(options: {
	seconds: number;
	pollMs?: number;
	statuses?: string[];
	timerEarlyMs?: number;
}) {
	const { seconds, pollMs = 0, statuses = [], timerEarlyMs = 0 } = options;
	let elapsed = 0;
	let polls = 0;
	const sleeps: number[] = [];
	const ctx: FlowContext = {
		client: {
			runCode: async () => {
				elapsed += pollMs;
				return { status: statuses[polls++] ?? "running" };
			},
			runCodeWithDestructiveApproval: async () => {
				throw new Error("Unexpected write");
			},
		},
		color: { enabled: false },
		json: true,
		workspace: "connect",
		flow: { watch: seconds },
		now: () => elapsed,
		sleep: async (ms) => {
			sleeps.push(ms);
			elapsed += ms - timerEarlyMs;
		},
	};
	const stdout = spyOn(console, "log").mockImplementation(() => {});
	try {
		const exitCode = await watchRun(ctx, "run-1");
		return { exitCode, elapsed, polls, sleeps };
	} finally {
		stdout.mockRestore();
	}
}

it("waits only the remaining time before a watch deadline", async () => {
	expect(await watch({ seconds: 1 })).toEqual({
		exitCode: 3,
		elapsed: 1_000,
		polls: 1,
		sleeps: [1_000],
	});
	// Normal pacing until the last, shorter wait.
	expect(await watch({ seconds: 12 })).toEqual({
		exitCode: 3,
		elapsed: 12_000,
		polls: 3,
		sleeps: [5_000, 5_000, 2_000],
	});
});

it("counts a slow poll against the watch deadline", async () => {
	expect(await watch({ seconds: 6, pollMs: 4_000 })).toEqual({
		exitCode: 3,
		elapsed: 6_000,
		polls: 1,
		sleeps: [2_000],
	});
	expect(await watch({ seconds: 1, pollMs: 3_000 })).toEqual({
		exitCode: 3,
		elapsed: 3_000,
		polls: 1,
		sleeps: [],
	});
});

it("does not poll again when the last timer fires early", async () => {
	const result = await watch({ seconds: 1, timerEarlyMs: 1 });
	expect(result).toMatchObject({ exitCode: 3, polls: 1, sleeps: [1_000] });
});

it("exits without waiting when the run has already completed", async () => {
	expect(await watch({ seconds: 60, statuses: ["completed"] })).toEqual({
		exitCode: 0,
		elapsed: 0,
		polls: 1,
		sleeps: [],
	});
});
