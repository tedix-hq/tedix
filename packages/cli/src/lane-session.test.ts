import { expect, test, vi } from "bun:test";
import type { AgentSession, AgentSessionSnapshot } from "./agent-adapter";
import { AgentEvents, AgentRuntime } from "./agent-runtime";
import { runSessionTurn } from "./lane-session";

async function manage(session: AgentSession) {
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
	return { runtime, session: managed };
}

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
		const managed = await manage(session);
		const result = await runSessionTurn(
			managed,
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

test.each(["answered", "interrupted", "unconfirmed"] as const)(
	"stopping the session settles as %s",
	async (outcome) => {
		const events = new AgentEvents();
		const result = 'TEDIX_LANE_RESULT {"outcome":"completed"}';
		const turnId = "stopping-turn";
		let pending: AgentSessionSnapshot["pending"];
		let stopping = false;
		let reads = 0;
		let closes = 0;
		const interruptRequested = Promise.withResolvers<void>();
		const managed = await manage({
			events,
			async startTurn({ marker }) {
				pending = { marker, turnId };
				events.push({
					type: "message",
					turnId,
					role: "assistant",
					text: outcome === "answered" ? result : "Still working",
				});
			},
			async interrupt() {
				interruptRequested.resolve();
				if (outcome === "unconfirmed") return;
				events.push({
					type: "turn_observation_lost",
					turnId,
					message: "Session disappeared while stopping",
				});
				throw new Error(
					"Session disappeared before interrupt was acknowledged",
				);
			},
			async isTurnStopped() {
				reads++;
				return outcome !== "unconfirmed" && reads === 2;
			},
			async recover() {
				throw new Error("Unexpected recovery");
			},
			snapshot: () => ({
				version: 1,
				sessionId: "test",
				cwd: "/test",
				settings: {},
				pending,
			}),
			async close() {
				closes++;
				events.push({ type: "session_status", status: "closed" });
				events.end();
			},
		});
		vi.useFakeTimers();
		try {
			const run = runSessionTurn(managed, "brief", {
				onTurnStarted: () => {
					stopping = true;
				},
				shouldStop: () => stopping,
			});
			await interruptRequested.promise;
			if (outcome === "unconfirmed") {
				vi.advanceTimersByTime(30_000);
				await expect(run).rejects.toThrow(
					"Agent run stop could not be confirmed",
				);
			} else {
				vi.advanceTimersByTime(1000);
				await Promise.resolve();
				vi.advanceTimersByTime(1000);
				expect(await run).toEqual(
					outcome === "answered"
						? { exit: 0, message: result }
						: { exit: 1, message: "Agent turn interrupted" },
				);
				expect(reads).toBe(2);
			}
		} finally {
			vi.useRealTimers();
		}
		expect(closes).toBe(1);
	},
);

test.each([true, false])(
	"observes a saved turn without sending again (result recovered: %s)",
	async (recovered) => {
		const events = new AgentEvents();
		const pending = { marker: "[saved marker]", turnId: "saved-run" };
		const declaration = 'TEDIX_LANE_RESULT {"outcome":"completed"}';
		const failure = {
			kind: "transport_interrupted",
			retryable: true,
			phase: "turn",
			message: "The agent host disconnected before the turn result was saved.",
		} as const;
		const managed = await manage({
			events,
			async startTurn() {
				throw new Error("A recovered turn must not be sent again");
			},
			async recover(marker, turnId) {
				expect({ marker, turnId }).toEqual(pending);
				if (recovered) {
					events.push({
						type: "message",
						turnId: pending.turnId,
						role: "assistant",
						phase: "final",
						text: declaration,
					});
					events.push({
						type: "turn_terminal",
						turnId: pending.turnId,
						status: "completed",
					});
				} else {
					events.push({
						type: "turn_terminal",
						turnId: pending.turnId,
						status: "failed",
						failure,
					});
				}
				return "delivered";
			},
			async interrupt() {},
			snapshot: () => ({
				version: 1,
				sessionId: "test",
				cwd: "/test",
				settings: {},
				pending,
			}),
			async close() {
				events.end();
			},
		});
		const result = await runSessionTurn(managed, "original brief", { pending });
		expect(result).toEqual(
			recovered
				? { exit: 0, message: declaration }
				: { exit: 1, message: failure.message, failure },
		);
	},
);

const providerStartError =
	"The provider could not start this turn. Retry the turn; if it keeps failing, check the provider setup and server logs.";

test.each([
	{ first: "session-store error", second: "success" },
	{ first: "session-store error", second: "session-store error" },
	{ first: "provider startup message", second: "success" },
	{ first: "provider startup failure", second: "provider startup message" },
	{ first: "app-server exit", second: "success" },
	{ first: "app-server exit", second: "app-server exit" },
])("retries $first once and settles on $second", async ({ first, second }) => {
	const events = new AgentEvents();
	let pending: AgentSessionSnapshot["pending"];
	const sent: string[] = [];
	const markers: string[] = [];
	const session: AgentSession = {
		events,
		async startTurn({ text, marker }) {
			expect(markers.at(-1)).toBe(marker);
			sent.push(text);
			const turnId = `turn-${sent.length}`;
			pending = { marker, turnId };
			events.push({ type: "turn_started", turnId, marker });
			const outcome = sent.length === 1 ? first : second;
			if (outcome === "app-server exit")
				events.push({
					type: "turn_terminal",
					turnId,
					status: "failed",
					failure: {
						kind: "provider_process_exited",
						phase: "turn",
						retryable: true,
						message: "Codex app-server closed",
					},
				});
			else if (
				outcome === "session-store error" ||
				outcome === "provider startup failure"
			)
				events.push({
					type: "turn_terminal",
					turnId,
					status: "failed",
					failure: {
						kind: "fatal",
						retryable: false,
						phase: "turn",
						message:
							outcome === "session-store error"
								? "Failed to execute statement"
								: providerStartError,
					},
				});
			else {
				events.push({
					type: "message",
					turnId,
					role: "assistant",
					text: outcome === "success" ? "done" : providerStartError,
					phase: "final",
				});
				events.push({ type: "turn_terminal", turnId, status: "completed" });
			}
		},
		async recover() {
			throw new Error("Unexpected recovery");
		},
		async interrupt() {},
		snapshot: () => ({
			version: 1,
			sessionId: "test",
			cwd: "/test",
			settings: {},
			pending,
		}),
		async close() {
			events.end();
		},
	};
	const result = await runSessionTurn(await manage(session), "brief", {
		checkpoint: ({ marker }) => markers.push(marker),
	});
	expect(result).toMatchObject(
		second === "success"
			? { exit: 0, message: "done" }
			: second === "app-server exit"
				? { exit: 1, failure: { kind: "provider_process_exited" } }
				: second === "session-store error"
					? {
							exit: 1,
							message:
								"Agent host reported: Failed to execute statement. The database cause was not reported. Check the host and provider logs for this run.",
							failure: {
								kind: "session_store_unavailable",
								retryable: false,
								phase: "turn",
							},
						}
					: { exit: 1, message: providerStartError },
	);
	expect(markers.at(-1)).toStartWith("[Tedix retry ");
	expect(sent).toHaveLength(2);
	expect(sent[1]).toContain(
		first === "session-store error"
			? "Failed to execute statement"
			: first === "app-server exit"
				? "app-server exited"
				: "The provider could not start",
	);
});
