import { expect, test } from "bun:test";
import type { AgentSession, AgentSessionSnapshot } from "./agent-adapter";
import { AgentEvents, AgentRuntime } from "./agent-runtime";
import { runSessionTurn } from "./lane-session";

test.each(["idle", "cancelled"] as const)(
	"waits for a busy session and handles %s before sending",
	async (outcome) => {
		const events = new AgentEvents();
		let pending: AgentSessionSnapshot["pending"];
		let admitted = true;
		const calls: string[] = [];
		const session: AgentSession = {
			events,
			async isIdle() {
				if (calls.length > 0) {
					calls.push("idle");
					return true;
				}
				calls.push("busy");
				admitted = outcome !== "cancelled";
				return false;
			},
			async startTurn({ marker }) {
				calls.push("send");
				pending = { marker, turnId: "new-turn" };
				events.push({
					type: "turn_terminal",
					turnId: "new-turn",
					status: "completed",
				});
			},
			async recover() {
				throw new Error("Unexpected recovery");
			},
			async interrupt() {
				calls.push("interrupt");
			},
			snapshot: () => ({
				version: 1,
				sessionId: "test",
				cwd: "/test",
				settings: {},
				pending,
			}),
			async close() {
				calls.push("close");
				events.end();
			},
		};
		const runtime = new AgentRuntime({
			capabilities: () => ({
				resume: "native",
				interrupt: true,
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
		const managed = await runtime.openSession({ cwd: "/test", settings: {} });
		const result = await runSessionTurn(
			{ runtime, session: managed },
			"brief",
			{
				async beforeSend() {
					calls.push("beforeSend");
				},
			},
			{ canStart: () => admitted },
		);
		expect(result.exit).toBe(outcome === "idle" ? 0 : 1);
		expect(calls).toEqual(
			outcome === "idle"
				? ["busy", "idle", "beforeSend", "send", "close"]
				: ["busy", "close"],
		);
	},
);
