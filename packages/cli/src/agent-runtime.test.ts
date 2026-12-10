import { expect, it } from "bun:test";
import type { AgentSession } from "./agent-adapter";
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
	expect(
		agentFailure(
			{
				status: 429,
				retryAt: 123,
				message:
					"Bearer private-value token=private-value https://user:password@example.invalid/?key=private-value",
			},
			"setup",
		),
	).toEqual({
		kind: "rate_limit",
		retryable: true,
		retryAt: 123,
		phase: "setup",
		message: "Bearer [redacted] token=[redacted] [redacted URL]",
	});
	expect(
		agentFailure(new AgentUnavailable("x".repeat(900)), "setup"),
	).toMatchObject({ kind: "unavailable", retryable: true });
	expect(
		agentFailure(new AgentUnavailable("x".repeat(900)), "setup").message.length,
	).toBe(500);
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
			steering: false,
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
		"lost reply",
	);
	await expect(runtime.startTurn(session, turn, checkpoint)).rejects.toThrow(
		"not sent again",
	);
	expect(sends).toBe(1);
	expect(checkpoints).toBe(1);
});
