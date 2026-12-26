import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { AgentSession, AgentSessionSnapshot } from "./agent-adapter";
import { AgentRuntime } from "./agent-runtime";
import { createTediAgentAdapter } from "./tedi-agent-adapter";

const marker = "turn-marker";
const runId = `tedi:mcp:${createHash("sha256").update(marker).digest("hex")}`;
const options = { cwd: "/tmp", model: "tedi", settings: {} };

async function readThroughTerminal(session: AgentSession) {
	const events = [];
	for await (const event of session.events) {
		events.push(event);
		if (event.type === "turn_terminal") return events;
	}
	throw new Error("Missing terminal event");
}

test("recovers and completes a turn whose reply is followed by a newer message", async () => {
	const messages = [
		{ role: "assistant", runId, status: "completed", text: "The reply" },
		{
			role: "assistant",
			runId: "later-run",
			status: "completed",
			text: "Later",
		},
	];
	const session = await createTediAgentAdapter({
		sessionKey: "tedi-session",
		deadline: AbortSignal.timeout(1_000),
		wait: async () => {},
		readTurn: async (id) => messages.find((m) => m.runId === id),
		sendTurn: async () => ({}),
		findRun: async (id) =>
			messages.find((m) => m.runId.endsWith(`:mcp:${id}`))?.runId,
	}).openSession(options);
	try {
		expect(await session.recover(marker)).toBe("delivered");
		expect((await readThroughTerminal(session)).slice(-2)).toEqual([
			{ type: "message", turnId: runId, role: "assistant", text: "The reply" },
			{ type: "turn_terminal", turnId: runId, status: "completed" },
		]);
	} finally {
		await session.close();
	}
});

test("emits a failed terminal when the deadline interrupts a message read", async () => {
	const deadline = new AbortController();
	const session = await createTediAgentAdapter({
		sessionKey: "tedi-session",
		deadline: deadline.signal,
		wait: async () => {},
		sendTurn: async () => ({ accepted: true, run_id: runId }),
		findRun: async () => undefined,
		readTurn: async (_id, signal) => {
			const pending = sleep(10_000, undefined, { signal });
			deadline.abort();
			await pending;
		},
	}).openSession(options);
	try {
		await session.startTurn({ marker, text: "Run this" });
		expect((await readThroughTerminal(session)).at(-1)).toMatchObject({
			type: "turn_terminal",
			turnId: runId,
			status: "failed",
		});
	} finally {
		await session.close();
	}
});

test("starts another turn in the same session after the provider rejects", async () => {
	const rejection = new Error("Provider unavailable");
	const starts: object[] = [];
	const session = await createTediAgentAdapter({
		sessionKey: "test-session",
		deadline: new AbortController().signal,
		readTurn: async () => null,
		findRun: async () => undefined,
		async sendTurn(input) {
			starts.push(input);
			if (starts.length === 1) throw rejection;
			return { accepted: true, run_id: runId };
		},
		wait: (_ms, signal) => sleep(10_000, undefined, { signal }),
	}).openSession(options);

	try {
		await expect(
			session.startTurn({ text: "First turn", marker: "first" }),
		).rejects.toBe(rejection);
		await session.startTurn({ text: "Second turn", marker });
		expect(starts).toHaveLength(2);
		expect(starts[1]).toMatchObject({
			session_key: "test-session",
			text: "Second turn",
		});
	} finally {
		await session.close();
	}
});

/** One durable cloud turn behind two CLI processes. Counts every send. */
function fakeCloud(reads: {
	fail: number;
	pendingReads: number;
	error?: string;
}) {
	const sends: string[] = [];
	const failRead = () => {
		if (reads.fail <= 0) return;
		reads.fail--;
		throw new Error(reads.error ?? "Execution error: unusable reply");
	};
	return {
		sends,
		provider(deadline: AbortSignal) {
			return {
				sessionKey: "tedi-session",
				deadline,
				wait: async () => {
					await sleep(1);
				},
				sendTurn: async (input: object) => {
					const id = (input as { client_request_id: string }).client_request_id;
					if (!sends.includes(id)) sends.push(id);
					return { accepted: true, run_id: `tedi:mcp:${id}` };
				},
				findRun: async (id: string): Promise<string | undefined> => {
					failRead();
					return sends.includes(id) ? `tedi:mcp:${id}` : undefined;
				},
				readTurn: async (runId: string) => {
					failRead();
					if (reads.pendingReads-- > 0) return null;
					return { runId, status: "completed", text: "Done" };
				},
			};
		},
	};
}

const noPause = { wait: async () => {}, retryWaits: [0, 0, 0, 0] };

test("a restarted process reattaches to the same cloud turn through read failures", async () => {
	const cloud = fakeCloud({ fail: 0, pendingReads: 2 });
	const first = new AgentRuntime(
		createTediAgentAdapter(cloud.provider(new AbortController().signal)),
		noPause,
	);
	const original = await first.openSession(options);
	const checkpoints: AgentSessionSnapshot[] = [];
	await first.startTurn(
		original,
		{ text: "Run this", marker },
		async (snapshot) => {
			checkpoints.push(snapshot);
		},
	);
	expect(checkpoints.at(-1)?.pending).toEqual({ marker, turnId: runId });
	await original.close();

	// Restart once with the acceptance receipt, once with only the pre-send marker.
	for (const resume of [
		checkpoints.at(-1)!,
		{ ...checkpoints[0]!, pending: { marker } },
	]) {
		const reads = { fail: 0, pendingReads: 1 };
		const restarted = fakeCloud(reads);
		restarted.sends.push(...cloud.sends);
		const runtime = new AgentRuntime(
			createTediAgentAdapter(restarted.provider(new AbortController().signal)),
			noPause,
		);
		const session = await runtime.openSession({ ...options, resume });
		reads.fail = 6;
		await runtime.startTurn(
			session,
			{ text: "Run this", marker },
			async () => {},
		);
		expect(session.snapshot().pending).toEqual({ marker, turnId: runId });
		expect((await readThroughTerminal(session)).at(-1)).toEqual({
			type: "turn_terminal",
			turnId: runId,
			status: "completed",
		});
		expect(restarted.sends).toEqual(cloud.sends);
		await session.close();
	}
	expect(cloud.sends).toHaveLength(1);
});

test("a resume under another model, settings or session is refused before any call", async () => {
	const cloud = fakeCloud({ fail: 0, pendingReads: 0 });
	const calls: string[] = [];
	const provider = cloud.provider(new AbortController().signal);
	const runtime = new AgentRuntime(
		createTediAgentAdapter({
			...provider,
			sendTurn: (input) => {
				calls.push("sendTurn");
				return provider.sendTurn(input);
			},
			findRun: (id) => {
				calls.push("findRun");
				return provider.findRun(id);
			},
		}),
		noPause,
	);
	const resume: AgentSessionSnapshot = {
		version: 1,
		sessionId: "tedi-session",
		cwd: options.cwd,
		model: options.model,
		settings: options.settings,
		pending: { marker, turnId: runId },
	};
	await expect(
		runtime.openSession({ ...options, model: "other-tedi", resume }),
	).rejects.toThrow(
		"Resume must keep the original workspace, model and settings",
	);
	await expect(
		runtime.openSession({ ...options, settings: { effort: "high" }, resume }),
	).rejects.toThrow(
		"Resume must keep the original workspace, model and settings",
	);
	await expect(
		runtime.openSession({
			...options,
			resume: { ...resume, sessionId: "other-session" },
		}),
	).rejects.toThrow("Tedi resume belongs to a different session");
	expect(calls).toEqual([]);
	expect(cloud.sends).toEqual([]);
});

test("a wait that hits its deadline fails the watch but leaves the cloud turn to be reattached", async () => {
	const cloud = fakeCloud({ fail: 0, pendingReads: Infinity });
	const deadline = new AbortController();
	const runtime = new AgentRuntime(
		createTediAgentAdapter(cloud.provider(deadline.signal)),
		noPause,
	);
	const session = await runtime.openSession(options);
	await runtime.startTurn(
		session,
		{ text: "Run this", marker },
		async () => {},
	);
	deadline.abort();
	const terminal = (await readThroughTerminal(session)).at(-1);
	expect(terminal).toMatchObject({
		type: "turn_terminal",
		turnId: runId,
		status: "failed",
		failure: {
			kind: "unavailable",
			message: `Timed out waiting for Tedi turn ${runId} reply`,
		},
	});
	const pending = session.snapshot().pending;
	await session.close();

	const later = fakeCloud({ fail: 0, pendingReads: 0 });
	later.sends.push(...cloud.sends);
	const resumed = new AgentRuntime(
		createTediAgentAdapter(later.provider(new AbortController().signal)),
		noPause,
	);
	const reopened = await resumed.openSession({
		...options,
		resume: { version: 1, sessionId: "tedi-session", ...options, pending },
	});
	await resumed.startTurn(
		reopened,
		{ text: "Run this", marker },
		async () => {},
	);
	expect((await readThroughTerminal(reopened)).at(-1)).toMatchObject({
		status: "completed",
	});
	expect(cloud.sends).toHaveLength(1);
	expect(later.sends).toEqual(cloud.sends);
	await reopened.close();
});

test("a refused read ends the watch at once and is not the tedi's failure", async () => {
	const reads = {
		fail: Infinity,
		pendingReads: 0,
		error: "FORBIDDEN: this tool is unavailable to you",
	};
	const cloud = fakeCloud(reads);
	const runtime = new AgentRuntime(
		createTediAgentAdapter(cloud.provider(new AbortController().signal)),
		noPause,
	);
	const session = await runtime.openSession(options);
	await runtime.startTurn(
		session,
		{ text: "Run this", marker },
		async () => {},
	);
	expect((await readThroughTerminal(session)).at(-1)).toMatchObject({
		status: "failed",
		failure: { kind: "transport_interrupted" },
	});
	await session.close();
});

test("a refused send is not recovered, even when an earlier run exists", async () => {
	const cloud = fakeCloud({ fail: 0, pendingReads: 0 });
	const provider = cloud.provider(new AbortController().signal);
	const found: string[] = [];
	const runtime = new AgentRuntime(
		createTediAgentAdapter({
			...provider,
			sendTurn: async () => {
				throw new Error("UNAUTHORIZED: sign in again");
			},
			findRun: async (id) => {
				found.push(id);
				return runId;
			},
		}),
		noPause,
	);
	const session = await runtime.openSession(options);
	await expect(
		runtime.startTurn(session, { text: "Run this", marker }, async () => {}),
	).rejects.toThrow("UNAUTHORIZED");
	expect(found).toEqual([]);
	await session.close();
});
