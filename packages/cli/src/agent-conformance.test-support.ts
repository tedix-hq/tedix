import { describe, expect, it } from "bun:test";
import type {
	AgentAdapter,
	AgentEvent,
	AgentSession,
	AgentSessionSnapshot,
} from "./agent-adapter";
import { AgentRuntime } from "./agent-runtime";
import { agentFailure } from "./agent-failure";

export interface AdapterFixture {
	adapter: AgentAdapter;
	cwd: string;
	model: string;
	timeoutSetup(): void;
	releaseSetup?(): void;
	loseSendReply(disconnect: () => void): void;
	complete(): void;
	request(pending: boolean): void;
	sends(): number;
	setups(): number;
}

async function terminal(session: AgentSession) {
	const events: AgentEvent[] = [];
	const iterator = session.events[Symbol.asyncIterator]();
	for (;;) {
		const next = await iterator.next();
		if (next.done) throw new Error("Stream ended without a terminal");
		const event = next.value;
		events.push(event);
		if (event.type === "turn_terminal") return { event, events };
	}
}

/** Every adapter uses these same assertions; fixtures control only the provider boundary. */
export function adapterConformance(
	name: string,
	fixture: () => AdapterFixture,
) {
	describe(`${name} adapter conformance`, () => {
		it("retries a setup timeout without changing availability or duplicating setup", async () => {
			const host = fixture();
			const before = host.setups();
			host.timeoutSetup();
			const pauses: number[] = [];
			const runtime = new AgentRuntime(host.adapter, {
				wait: async (ms) => {
					pauses.push(ms);
					host.releaseSetup?.();
				},
				retryWaits: [1],
			});
			const session = await runtime.openSession({
				cwd: host.cwd,
				model: host.model,
				settings: {},
			});
			try {
				expect(pauses).toEqual([1]);
				expect(host.setups() - before).toBe(1);
				expect((await runtime.probe()).installed).toBe(true);
				expect(
					agentFailure(
						Object.assign(new Error("setup"), { code: "ETIMEDOUT" }),
						"setup",
					),
				).toMatchObject({
					kind: "unavailable",
					retryable: true,
					phase: "setup",
				});
			} finally {
				await session.close();
			}
		}, 25_000);

		it("completes a turn with an answer and a strong terminal", async () => {
			const host = fixture();
			const runtime = new AgentRuntime(host.adapter);
			const session = await runtime.openSession({
				cwd: host.cwd,
				model: host.model,
				settings: {},
			});
			try {
				await runtime.startTurn(
					session,
					{ text: "answer", marker: "marker:complete" },
					async () => {},
				);
				host.complete();
				const result = await terminal(session);
				expect(result.event.status).toBe("completed");
				expect(
					result.events.some(
						(event) => event.type === "message" && event.text === "Answer",
					),
				).toBe(true);
				// Confirming a finished turn must not reopen it and block the next one.
				expect(await session.recover("marker:complete")).toBe("delivered");
				await runtime.startTurn(
					session,
					{ text: "answer again", marker: "marker:next" },
					async () => {},
				);
				host.complete();
				expect((await terminal(session)).event.status).toBe("completed");
			} finally {
				await session.close();
			}
		}, 25_000);

		it("honors capabilities and confirms interrupt with an interrupted terminal", async () => {
			const host = fixture();
			const capabilities = host.adapter.capabilities();
			const runtime = new AgentRuntime(host.adapter);
			const session = await runtime.openSession({
				cwd: host.cwd,
				model: host.model,
				settings: {},
			});
			try {
				expect(typeof session.interrupt === "function").toBe(
					capabilities.interrupt,
				);
				await runtime.startTurn(
					session,
					{ text: "hold", marker: "marker:interrupt" },
					async () => {},
				);
				if (!capabilities.steering) {
					let steeringCheckpoints = 0;
					await expect(
						runtime.startTurn(
							session,
							{ text: "second", marker: "marker:steer" },
							async () => {
								steeringCheckpoints++;
							},
						),
					).rejects.toThrow("does not support steering");
					expect(steeringCheckpoints).toBe(0);
				}
				if (capabilities.interrupt) {
					await runtime.interrupt(session);
					expect((await terminal(session)).event.status).toBe("interrupted");
				} else await expect(runtime.interrupt(session)).rejects.toThrow();
			} finally {
				await session.close();
			}
		}, 25_000);

		it("reports pending and resolved provider requests without ending the turn", async () => {
			const host = fixture();
			if (!host.adapter.capabilities().approvals) return;
			const runtime = new AgentRuntime(host.adapter);
			const session = await runtime.openSession({
				cwd: host.cwd,
				model: host.model,
				settings: {},
			});
			try {
				await runtime.startTurn(
					session,
					{ text: "hold", marker: "marker:request" },
					async () => {},
				);
				host.request(true);
				const iterator = session.events[Symbol.asyncIterator]();
				let pending: Extract<AgentEvent, { type: "request" }> | undefined;
				while (!pending) {
					const next = await iterator.next();
					if (next.done) throw new Error("Request ended the stream");
					expect(next.value.type).not.toBe("turn_terminal");
					if (next.value.type === "request") pending = next.value;
				}
				expect(pending.status).toBe("pending");
				host.request(false);
				host.complete();
				let resolved = false;
				for (;;) {
					const next = await iterator.next();
					if (next.done) throw new Error("Missing terminal");
					if (next.value.type === "request")
						resolved =
							next.value.status === "resolved" && next.value.id === pending.id;
					if (next.value.type === "turn_terminal") {
						expect(next.value.status).toBe("completed");
						break;
					}
				}
				expect(resolved).toBe(true);
			} finally {
				await session.close();
			}
		}, 25_000);

		it("reattaches after an accepted send loses its reply, without sending again", async () => {
			const host = fixture();
			const runtime = new AgentRuntime(host.adapter, {
				wait: async () => {},
				retryWaits: [1],
			});
			const session = await runtime.openSession({
				cwd: host.cwd,
				model: host.model,
				settings: {},
			});
			let saved = session.snapshot();
			const before = host.sends();
			host.loseSendReply(() => void session.close());
			const turn = { text: "hold", marker: "marker:restart" };
			// Crash window: only the pre-send intent made it to durable storage.
			await runtime.startTurn(session, turn, async (snapshot) => {
				if (!snapshot.pending?.turnId) saved = snapshot;
			});
			await session.close();
			const freshRuntime = new AgentRuntime(host.adapter);
			const resumed = await freshRuntime.openSession({
				cwd: host.cwd,
				model: host.model,
				settings: {},
				resume: JSON.parse(JSON.stringify(saved)) as AgentSessionSnapshot,
			});
			try {
				expect(host.adapter.capabilities().resume).not.toBe("none");
				await freshRuntime.startTurn(resumed, turn, async () => {});
				expect(host.sends() - before).toBe(1);
				host.complete();
				expect((await terminal(resumed)).event.status).toBe("completed");
			} finally {
				await resumed.close();
			}
		}, 25_000);
	});
}
