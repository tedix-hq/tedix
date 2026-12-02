import type {
	AgentAdapter,
	AgentSession,
	AgentSessionSnapshot,
} from "./agent-adapter";
import {
	adapterConformance,
	type AdapterFixture,
} from "./agent-conformance.test-support";
import { AgentEvents } from "./agent-runtime";
import { AgentUnavailable } from "./agent-unavailable";

function fakeFixture(): AdapterFixture {
	const rows = new Map<
		string,
		{ snapshot: AgentSessionSnapshot; events?: AgentEvents; running: boolean }
	>();
	let timeout = false;
	let lostReply = false;
	let sends = 0;
	const adapter: AgentAdapter = {
		capabilities: () => ({
			resume: "native",
			interrupt: true,
			steering: false,
			longLivedProcess: true,
			pushesStatus: true,
			terminalStatusQuality: "strong",
			approvals: true,
		}),
		probe: async () => ({
			installed: true,
			signedIn: true,
			models: ["test"],
			quota: null,
		}),
		async openSession(options) {
			const sessionId = options.resume?.sessionId ?? options.setupId!;
			let row = rows.get(sessionId);
			if (!row) {
				row = {
					snapshot: {
						version: 1,
						sessionId,
						cwd: options.cwd,
						model: options.model,
						settings: options.settings,
					},
					running: false,
				};
				rows.set(sessionId, row);
			}
			if (timeout) {
				timeout = false;
				throw new AgentUnavailable("Setup timed out after allocation");
			}
			const record = row;
			const events = new AgentEvents();
			record.events = events;
			const snapshot = structuredClone(options.resume ?? record.snapshot);
			const session: AgentSession = {
				events,
				async startTurn({ marker }) {
					if (record.running) throw new Error("Steering unsupported");
					sends++;
					snapshot.pending = { marker, turnId: `turn-${sends}` };
					record.snapshot = structuredClone(snapshot);
					record.running = true;
					events.push({
						type: "turn_started",
						marker,
						turnId: snapshot.pending.turnId!,
					});
					if (lostReply) {
						lostReply = false;
						throw new AgentUnavailable("Send reply lost");
					}
				},
				async recover(marker) {
					if (record.snapshot.pending?.marker !== marker) return "unknown";
					snapshot.pending = { ...record.snapshot.pending };
					return "delivered";
				},
				snapshot: () => structuredClone(snapshot),
				async interrupt() {
					record.running = false;
					events.push({
						type: "turn_terminal",
						turnId: snapshot.pending!.turnId!,
						status: "interrupted",
					});
				},
				async close() {
					events.end();
					record.events = undefined;
				},
			};
			return session;
		},
	};
	return {
		adapter,
		cwd: "/fictional",
		model: "test",
		timeoutSetup: () => {
			timeout = true;
		},
		loseSendReply: () => {
			lostReply = true;
		},
		complete() {
			for (const row of rows.values())
				if (row.running) {
					row.running = false;
					const turnId = row.snapshot.pending!.turnId!;
					row.events?.push({
						type: "message",
						turnId,
						role: "assistant",
						text: "Answer",
					});
					row.events?.push({
						type: "turn_terminal",
						turnId,
						status: "completed",
					});
				}
		},
		request(pending) {
			for (const row of rows.values())
				if (row.running)
					row.events?.push({
						type: "request",
						turnId: row.snapshot.pending!.turnId!,
						id: "provider-request",
						status: pending ? "pending" : "resolved",
					});
		},
		sends: () => sends,
		setups: () => rows.size,
	};
}

adapterConformance("fake", fakeFixture);
