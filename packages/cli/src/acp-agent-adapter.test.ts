import { expect, it } from "bun:test";
import { AcpAgentAdapter } from "./acp-agent-adapter";
import { acpAgents } from "./acp-agents";
import { type AcpConnection } from "./acp-process";
import {
	adapterConformance,
	type AdapterFixture,
} from "./agent-conformance.test-support";

function fixture(agent: keyof typeof acpAgents): AdapterFixture {
	let setups = 0;
	let sends = 0;
	let slow = false;
	let complete: (() => void) | undefined;
	const connection: AcpConnection = {
		async call(method) {
			if (method === "initialize")
				return { agentCapabilities: { loadSession: true } };
			if (method === "session/new") {
				setups++;
				if (slow) {
					slow = false;
					await Bun.sleep(15);
				}
				return { sessionId: "fixture", models: { currentModelId: "test" } };
			}
			if (method === "session/prompt") {
				sends++;
				return new Promise((resolve) => {
					complete = () => resolve({ stopReason: "end_turn" });
				});
			}
			throw new Error(`Unexpected call ${method}`);
		},
		notify(method) {
			if (method === "session/cancel") complete?.();
		},
		async stop() {},
	};
	const adapter = new AcpAgentAdapter(acpAgents[agent], {
		connect: () => connection,
		setupTimeoutMs: 10,
	});
	return {
		adapter,
		cwd: "/fictional",
		model: "test",
		timeoutSetup: () => {
			slow = true;
		},
		// ACP returns the prompt reply at terminal, not at delivery. Detaching before
		// that reply must keep the same running process, with no second prompt.
		loseSendReply() {},
		complete() {
			connection.onNotification?.("session/update", {
				sessionId: "fixture",
				update: {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "Answer" },
				},
			});
			complete?.();
		},
		request(pending) {
			if (pending)
				void connection.onRequest?.("session/request_permission", {
					sessionId: "fixture",
				});
		},
		sends: () => sends,
		setups: () => setups,
	};
}

for (const agent of ["antigravity", "devin"] as const)
	adapterConformance(`${agent} ACP`, () => fixture(agent));

it("leaves a lost prompt delivery unknown and never replays it", async () => {
	let sends = 0;
	const connection: AcpConnection = {
		async call(method) {
			if (method === "initialize") return {};
			if (method === "session/new") return { sessionId: "uncertain" };
			sends++;
			throw new Error("connection lost after write");
		},
		notify() {},
		async stop() {},
	};
	const adapter = new AcpAgentAdapter(acpAgents.devin, {
		connect: () => connection,
	});
	const session = await adapter.openSession({
		cwd: "/fictional",
		settings: {},
	});
	await session.startTurn({ text: "brief", marker: "marker" });
	await Bun.sleep(0);
	expect(await session.recover("marker")).toBe("unknown");
	expect(sends).toBe(1);
	await adapter.shutdown();
});
