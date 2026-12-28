import { expect, test } from "bun:test";
import {
	AgentEvents,
	AgentRuntime,
	AGENT_STALL_WARNING_MS,
} from "../../agent-runtime";
import type { Receipt } from "../../lane-receipts";
import { runSessionTurn } from "../../lane-session";
import { agentResultFailure } from "../../runner-settlement";
import { settlementFailureClass } from "../../runner-settlement-receipt";
import { createT3Silence, T3_OUTAGE_WAIT_MS } from "./t3-silence";

/** A turn that stays silent until the runtime's stall monitor stops it. */
async function stalledRun(outage: boolean) {
	const events = new AgentEvents();
	const snapshot = {
		version: 1 as const,
		sessionId: "test",
		cwd: "/test",
		settings: {},
		pending: undefined as { marker: string; turnId?: string } | undefined,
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
		openSession: async () => ({
			events,
			snapshot: () => snapshot,
			async close() {
				events.end();
			},
			async startTurn({ marker }) {
				snapshot.pending = { marker, turnId: "run" };
				events.push({ type: "turn_started", turnId: "run", marker });
			},
			async recover() {
				throw new Error("Unexpected recovery");
			},
			async interrupt() {
				events.push({
					type: "turn_terminal",
					turnId: "run",
					status: "interrupted",
				});
			},
			stalledByOutage: () => outage,
		}),
	});
	const session = await runtime.openSession(snapshot);
	const result = await runSessionTurn(
		{ runtime, session },
		"brief",
		{},
		{ providerStallMs: 5 },
	);
	// What the runner then records, as for any failed T3 run.
	const receipt = {
		outcome: "failed",
		transportInterrupted: result.failure?.kind === "transport_interrupted",
	} as Receipt;
	receipt.failure = agentResultFailure(receipt);
	return settlementFailureClass(receipt);
}

test("silence shared by T3 turns waits, ends as environment and lifts once T3 answers", async () => {
	let at = 0;
	const t3 = createT3Silence(() => at);
	const [first, second] = [t3.watch(), t3.watch()];
	first.read("a");
	second.read("a");
	at += 3 * AGENT_STALL_WARNING_MS;
	expect(t3.outage()).toBe(true);
	expect(first.stall()).toBe("wait");
	expect(second.stall()).toBe("wait");
	at += T3_OUTAGE_WAIT_MS;
	expect(first.stall()).toBe("outage");
	first.close();
	// The other one is now alone, but T3 has not answered since it was held.
	expect(second.stall()).toBe("outage");
	expect(t3.outage()).toBe(true);
	second.read("b");
	expect(t3.outage()).toBe(false);
	expect(await stalledRun(true)).toBe("environment");
});

test("a turn silent while other T3 turns move is the task's own stall", async () => {
	let at = 0;
	const t3 = createT3Silence(() => at);
	const [quiet, busy] = [t3.watch(), t3.watch()];
	quiet.read("a");
	busy.read("a");
	at += 3 * AGENT_STALL_WARNING_MS;
	busy.read("b");
	expect(t3.outage()).toBe(false);
	expect(quiet.stall()).toBe("stall");
	expect(await stalledRun(false)).toBe("task");
});
