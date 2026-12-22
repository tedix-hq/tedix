import { expect, it } from "bun:test";
import type { AgentEvent, AgentSession } from "./agent-adapter";
import { AgentEvents, AgentRuntime } from "./agent-runtime";
import { AgentUnavailable } from "./agent-unavailable";
import { agentFailure } from "./agent-failure";

it("classifies typed failures ahead of misleading text and bounds redacted messages", () => {
	expect(
		agentFailure(
			Object.assign(new Error("quota timed out"), { status: 401 }),
			"turn",
		),
	).toMatchObject({ kind: "auth", retryable: false, phase: "turn" });
	const limited = agentFailure(
		{
			status: 429,
			retryAt: 123,
			message:
				"Busy: Bearer private-value token=private-value https://user:password@example.invalid/?key=private-value",
		},
		"setup",
	);
	expect(limited).toMatchObject({
		kind: "rate_limit",
		retryable: true,
		retryAt: 123,
	});
	expect(limited.message).toContain("Busy");
	expect(limited.message).not.toMatch(
		/private-value|user:password|example\.invalid/,
	);

	const unavailable = agentFailure(
		new AgentUnavailable("x".repeat(900)),
		"setup",
	);
	expect(unavailable).toMatchObject({ kind: "unavailable", retryable: true });
	expect(unavailable.message.length).toBe(500);
});

it("never replays an unconfirmed send, including another call before restart", async () => {
	let sends = 0;
	let checkpoints = 0;
	const session: AgentSession = {
		events: new AgentEvents(),
		startTurn: async () => {
			sends++;
			throw new AgentUnavailable("lost reply");
		},
		recover: async () => "unknown",
		snapshot: () => ({
			version: 1,
			sessionId: "test",
			cwd: "/test",
			settings: {},
		}),
		close: async () => {},
	};
	const runtime = new AgentRuntime({
		capabilities: () => ({
			resume: "native",
			interrupt: false,
			steering: true,
			longLivedProcess: true,
			pushesStatus: true,
			terminalStatusQuality: "strong",
			approvals: false,
		}),
		probe: async () => ({
			installed: true,
			signedIn: null,
			models: null,
			quota: null,
		}),
		openSession: async () => session,
	});
	const turn = { text: "brief", marker: "unique" };
	const checkpoint = async () => {
		checkpoints++;
	};
	await expect(runtime.startTurn(session, turn, checkpoint)).rejects.toThrow(
		AgentUnavailable,
	);
	await expect(runtime.startTurn(session, turn, checkpoint)).rejects.toThrow();
	expect(sends).toBe(1);
	expect(checkpoints).toBe(1);
});

it("lets a consumer that fell behind catch up without losing state events", async () => {
	const events = new AgentEvents();
	events.push({ type: "turn_started", turnId: "t", marker: "m" });
	for (let index = 0; index < 5000; index++) {
		events.push({ type: "activity", turnId: "t" });
		events.push({
			type: "turn_snapshot",
			turnId: "t",
			telemetry: { turns: index } as never,
			liveness: { progress: String(index), busy: true },
		});
		events.push({ type: "session_status", status: "running" });
		if (index % 10 === 0)
			events.push({
				type: "message",
				turnId: "t",
				role: "assistant",
				text: String(index),
			});
	}
	events.push({ type: "turn_terminal", turnId: "t", status: "completed" });
	events.end();
	const received: AgentEvent[] = [];
	for await (const event of events) received.push(event);
	expect(received.length).toBeLessThan(2048);
	expect(
		received.flatMap((event) => (event.type === "message" ? [event.text] : [])),
	).toEqual(Array.from({ length: 500 }, (_, index) => String(index * 10)));
	expect(
		received.filter((event) => event.type === "turn_snapshot").at(-1),
	).toMatchObject({ liveness: { progress: "4999" } });
	expect(received.at(0)?.type).toBe("turn_started");
	expect(received.at(-1)?.type).toBe("turn_terminal");
});
