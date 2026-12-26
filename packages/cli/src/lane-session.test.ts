import { expect, test, vi } from "bun:test";
import type {
	AgentFailure,
	AgentSession,
	AgentSessionSnapshot,
} from "./agent-adapter";
import { AgentEvents, AgentRuntime } from "./agent-runtime";
import { runSessionTurn } from "./lane-session";

function fixture(pending?: AgentSessionSnapshot["pending"]) {
	const events = new AgentEvents();
	const snapshot: AgentSessionSnapshot = {
		version: 1,
		sessionId: "test",
		cwd: "/test",
		settings: {},
		pending,
	};
	async function open(overrides: Partial<AgentSession>) {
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
			openSession: async () => ({
				events,
				snapshot: () => snapshot,
				async close() {
					events.end();
				},
				async startTurn() {
					throw new Error("Unexpected send");
				},
				async recover() {
					throw new Error("Unexpected recovery");
				},
				...overrides,
			}),
		});
		return { runtime, session: await runtime.openSession(snapshot) };
	}
	return { events, snapshot, open };
}

test.each(["idle", "cancelled"] as const)(
	"waits for a busy session and handles %s before sending",
	async (outcome) => {
		const { events, snapshot, open } = fixture();
		let admitted = true;
		const calls: string[] = [];
		const managed = await open({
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
				snapshot.pending = { marker, turnId: "new-turn" };
				events.push({
					type: "turn_terminal",
					turnId: "new-turn",
					status: "completed",
				});
			},
			async interrupt() {
				calls.push("interrupt");
			},
			async close() {
				calls.push("close");
				events.end();
			},
		});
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
		const { events, snapshot, open } = fixture();
		const result = 'TEDIX_LANE_RESULT {"outcome":"completed"}';
		const turnId = "stopping-turn";
		let stopping = false;
		let reads = 0;
		let closes = 0;
		const interruptRequested = Promise.withResolvers<void>();
		const managed = await open({
			async startTurn({ marker }) {
				snapshot.pending = { marker, turnId };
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
				expect(closes).toBe(0);
				vi.advanceTimersByTime(1000);
				expect(await run).toEqual(
					outcome === "answered"
						? { exit: 0, message: result }
						: { exit: 1, message: "Agent turn interrupted" },
				);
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
		const pending = { marker: "[saved marker]", turnId: "saved-run" };
		const { events, open } = fixture(pending);
		const declaration = 'TEDIX_LANE_RESULT {"outcome":"completed"}';
		const failure = {
			kind: "transport_interrupted",
			retryable: true,
			phase: "turn",
			message: "The agent host disconnected before the turn result was saved.",
		} as const;
		const managed = await open({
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
		});
		const result = await runSessionTurn(managed, "original brief", { pending });
		expect(result).toEqual(
			recovered
				? { exit: 0, message: declaration }
				: { exit: 1, message: failure.message, failure },
		);
	},
);

test.each(["renewed", "lost", "superseded"])(
	"DNS recovery on the original coding session with lease or turn %s",
	async (outcome) => {
		const { events, snapshot, open } = fixture();
		const sends: string[] = [];
		let expiry = Date.now() + 60_000;
		const managed = await open({
			async canContinueTurn(expected) {
				expect(expected).toBe("first");
				return outcome !== "superseded";
			},
			async startTurn({ marker, text }) {
				sends.push(text);
				const turnId = sends.length === 1 ? "first" : "continued";
				snapshot.pending = { marker, turnId };
				events.push({ type: "turn_started", turnId, marker });
				if (turnId === "first") {
					events.push({
						type: "turn_terminal",
						turnId,
						status: "failed",
						failure: {
							kind: "fatal",
							phase: "turn",
							retryable: false,
							message:
								"Claude Code: API Error: Can't reach the API server (ENOTFOUND)",
						},
					});
					setTimeout(() => {
						expiry = outcome === "lost" ? 0 : expiry + 60_000;
					}, 25);
				} else {
					expect(marker).toStartWith("[Tedix retry ");
					events.push({ type: "turn_terminal", turnId, status: "completed" });
				}
			},
		});
		const result = await runSessionTurn(managed, "original brief", {
			dnsRecoveryLease: () => expiry,
		});
		expect(result.exit).toBe(outcome === "renewed" ? 0 : 1);
		expect(sends).toEqual(
			outcome === "renewed"
				? ["original brief", expect.stringContaining("continue")]
				: ["original brief"],
		);
	},
);

const providerStartError = "The provider could not start this turn.";
const storeFailure: AgentFailure = {
	kind: "fatal",
	retryable: false,
	phase: "turn",
	message: "Failed to execute statement",
};
const providerExit: AgentFailure = {
	kind: "provider_process_exited",
	retryable: true,
	phase: "turn",
	message: "Codex app-server closed",
};

test.each([
	{
		name: "session store failure",
		first: storeFailure,
		second: storeFailure,
		expected: {
			exit: 1,
			failure: { kind: "session_store_unavailable", retryable: false },
		},
	},
	{
		name: "provider startup message",
		first: providerStartError,
		second: "done",
		expected: { exit: 0, message: "done" },
	},
	{
		name: "provider startup failure",
		first: { ...storeFailure, message: providerStartError },
		second: providerStartError,
		expected: { exit: 1, message: providerStartError },
	},
	{
		name: "provider exit",
		first: providerExit,
		second: providerExit,
		expected: { exit: 1, failure: providerExit },
	},
])("retries $name once", async ({ first, second, expected }) => {
	const { events, snapshot, open } = fixture();
	const replies = [first, second];
	const markers: string[] = [];
	const managed = await open({
		async startTurn({ marker }) {
			expect(markers.at(-1)).toBe(marker);
			const reply = replies.shift();
			if (!reply) throw new Error("Unexpected extra send");
			const turnId = `turn-${replies.length}`;
			snapshot.pending = { marker, turnId };
			events.push({ type: "turn_started", turnId, marker });
			if (typeof reply === "string") {
				events.push({
					type: "message",
					turnId,
					role: "assistant",
					text: reply,
					phase: "final",
				});
				events.push({ type: "turn_terminal", turnId, status: "completed" });
			} else {
				events.push({
					type: "turn_terminal",
					turnId,
					status: "failed",
					failure: reply,
				});
			}
		},
	});
	const result = await runSessionTurn(managed, "brief", {
		checkpoint: ({ marker }) => markers.push(marker),
	});
	expect(result).toMatchObject(expected);
	expect(markers.at(-1)).toStartWith("[Tedix retry ");
	expect(replies).toHaveLength(0);
});
