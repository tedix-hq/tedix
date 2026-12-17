import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { AgentSession } from "./agent-adapter";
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
		call: async (_method, input) => ({
			messages: messages.slice(-(input as { limit: number }).limit),
		}),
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
		call: async (method, _input, signal) => {
			if (method === "run_tedi_turn") return { accepted: true, run_id: runId };
			if (signal) {
				const pending = sleep(10_000, undefined, { signal });
				deadline.abort();
				await pending;
			}
			return { messages: [] };
		},
	}).openSession(options);
	try {
		await session.startTurn({ marker, text: "Run this" });
		expect((await readThroughTerminal(session)).at(-1)).toMatchObject({
			type: "turn_terminal",
			turnId: runId,
			status: "failed",
			failure: { message: expect.stringContaining("Timed out waiting") },
		});
	} finally {
		await session.close();
	}
});

test("starts another turn in the same session after the provider rejects", async () => {
	const rejection = new Error("Provider unavailable");
	const starts: object[] = [];
	const adapter = createTediAgentAdapter({
		sessionKey: "test-session",
		deadline: new AbortController().signal,
		async call(method, input) {
			if (method === "messages_read") return { messages: [] };
			starts.push(input);
			if (starts.length === 1) throw rejection;
			expect(input).toHaveProperty("client_request_id");
			const { client_request_id } = input as { client_request_id: string };
			return { accepted: true, run_id: `test-run:mcp:${client_request_id}` };
		},
		wait: (_ms, signal) =>
			new Promise<void>((resolve) => {
				signal.addEventListener("abort", () => resolve(), { once: true });
			}),
	});
	const session = await adapter.openSession({
		cwd: process.cwd(),
		settings: {},
	});

	try {
		await expect(
			session.startTurn({ text: "First turn", marker: "first" }),
		).rejects.toBe(rejection);
		await session.startTurn({ text: "Second turn", marker: "second" });
		expect(starts).toHaveLength(2);
		expect(starts[1]).toMatchObject({
			session_key: "test-session",
			text: "Second turn",
		});
	} finally {
		await session.close();
	}
});
