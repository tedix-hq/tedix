import { expect, it } from "bun:test";
import {
	adapterConformance,
	type AdapterFixture,
} from "./agent-conformance.test-support";
import { AgentRuntime } from "./agent-runtime";
import { AgentUnavailable } from "./agent-unavailable";
import { createTediAgentAdapter } from "./tedi-agent-adapter";

function fixture() {
	const messages: Array<Record<string, unknown>> = [];
	const delays: number[] = [];
	let setupTimeout = false;
	let lostReply = false;
	let sends = 0;
	let failedReads = 0;
	let allocated = false;
	const adapter = createTediAgentAdapter({
		sessionKey: "fictional-session",
		async call(method, input) {
			const fields = input as Record<string, unknown>;
			if (method === "messages_read") {
				allocated = true;
				if (setupTimeout) {
					setupTimeout = false;
					throw new AgentUnavailable("Setup timed out");
				}
				if (failedReads > 0) {
					failedReads--;
					throw Object.assign(new Error("read unavailable"), { status: 503 });
				}
				return { messages: messages.slice(-Number(fields.limit)) };
			}
			sends++;
			const runId = `fictional:mcp:${fields.client_request_id}`;
			messages.push({
				role: "user",
				runId,
				status: "completed",
				text: fields.text,
			});
			if (lostReply) {
				lostReply = false;
				throw new AgentUnavailable("Send reply lost");
			}
			return { accepted: true, run_id: runId };
		},
		async wait(ms, signal) {
			delays.push(ms);
			await Bun.sleep(1);
			signal.throwIfAborted();
		},
	});
	return {
		adapter,
		cwd: "/fictional",
		model: "fictional",
		timeoutSetup: () => {
			setupTimeout = true;
		},
		loseSendReply: () => {
			lostReply = true;
		},
		complete() {
			const runId = messages.at(-1)?.runId;
			messages.push({
				role: "assistant",
				runId,
				status: "completed",
				text: "Answer",
			});
		},
		request() {},
		sends: () => sends,
		setups: () => Number(allocated),
		failReads(count: number) {
			failedReads = count;
		},
		messages,
		delays,
	} satisfies AdapterFixture & {
		failReads(count: number): void;
		messages: Array<Record<string, unknown>>;
		delays: number[];
	};
}

adapterConformance("tedi", fixture);

it("keeps observing after more than five unavailable reads and ignores another run's reply", async () => {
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
			{ text: "brief", marker: "marker:read-outage" },
			async () => {},
		);
		host.failReads(7);
		host.messages.push({
			role: "assistant",
			runId: "another:mcp:turn",
			status: "completed",
			text: "Wrong answer",
		});
		const iterator = session.events[Symbol.asyncIterator]();
		let successfulRead = false;
		while (!successfulRead) {
			const next = await iterator.next();
			expect(next.done).toBe(false);
			if (
				next.value!.type === "session_status" &&
				next.value!.status === "running"
			)
				successfulRead = true;
			expect(next.value!.type).not.toBe("turn_terminal");
		}
		const runId = session.snapshot().pending!.turnId;
		host.messages.push({
			role: "assistant",
			runId,
			status: "completed",
			text: "Own answer",
		});
		let answer = "";
		for (;;) {
			const next = await iterator.next();
			if (next.done) throw new Error("Missing terminal");
			if (next.value.type === "message") answer = next.value.text;
			if (next.value.type === "turn_terminal") {
				expect(next.value.status).toBe("completed");
				break;
			}
		}
		expect(answer).toBe("Own answer");
		expect(host.sends()).toBe(1);
		expect(host.delays.slice(0, 8)).toEqual([
			3000, 6000, 12000, 24000, 48000, 60000, 60000, 60000,
		]);
	} finally {
		await session.close();
	}
});
