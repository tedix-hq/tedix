import { expect, it } from "bun:test";
import { AcpAgentAdapter } from "./acp-agent-adapter";
import { acpAgents } from "./acp-agents";
import { acpProcess, type AcpConnection } from "./acp-process";
import {
	adapterConformance,
	type AdapterFixture,
} from "./agent-conformance.test-support";
import { AgentEvents, agentActivity } from "./agent-runtime";
import { laneProcessIdentity } from "./lane-process-recovery";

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

it("negotiates resume before load, and never loads an unsupported session", async () => {
	for (const [capabilities, expected] of [
		[
			{ sessionCapabilities: { resume: {} }, loadSession: true },
			"session/resume",
		],
		[{ loadSession: true }, "session/load"],
		[{}, "session/new"],
	] as const) {
		const calls: string[] = [];
		const sessionId = expected === "session/new" ? "fresh" : "existing";
		const connection: AcpConnection = {
			async call(method) {
				calls.push(method);
				return method === "initialize"
					? { agentCapabilities: capabilities }
					: { sessionId };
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
			resume: {
				version: 1,
				sessionId: "existing",
				cwd: "/fictional",
				settings: {},
			},
		});
		expect(calls).toEqual(["initialize", expected]);
		expect(session.snapshot().sessionId).toBe(sessionId);
		await adapter.shutdown();
	}
});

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

it("cancels through ACP before terminating an unresponsive process", async () => {
	const calls: string[] = [];
	const connection: AcpConnection = {
		async call(method) {
			if (method === "initialize") return {};
			if (method === "session/new") return { sessionId: "cancel" };
			return new Promise(() => {});
		},
		notify(method) {
			calls.push(method);
		},
		async stop() {
			calls.push("TERM/KILL");
		},
	};
	const adapter = new AcpAgentAdapter(
		{ ...acpAgents.devin, cancelGraceMs: 10 },
		{ connect: () => connection },
	);
	const session = await adapter.openSession({
		cwd: "/fictional",
		settings: {},
	});
	await session.startTurn({ text: "brief", marker: "marker" });
	await session.interrupt!();
	expect(calls).toEqual(["session/cancel"]);
	await Bun.sleep(20);
	expect(calls).toEqual(["session/cancel", "TERM/KILL"]);
	await adapter.shutdown();
});

it("suspends inactivity for requests, tools, subagents, and a machine sleep gap", async () => {
	const source = new AgentEvents();
	let offset = 0;
	const iterator = agentActivity(source, 15, () => Date.now() + offset)[
		Symbol.asyncIterator
	]();
	source.push({ type: "turn_started", marker: "m", turnId: "t" });
	await iterator.next();
	for (const event of [
		{ type: "tool", turnId: "t", id: "x", name: "tool", status: "open" },
		{ type: "request", turnId: "t", id: "x", status: "pending" },
		{ type: "subagent", turnId: "t", id: "x", status: "open" },
	] as const) {
		source.push(event);
		await iterator.next();
		const next = iterator.next();
		await Bun.sleep(30);
		if (event.type === "request") source.push({ ...event, status: "resolved" });
		else source.push({ ...event, status: "closed" });
		await next;
	}
	const next = iterator.next();
	offset = 60_000;
	await Bun.sleep(20);
	source.push({ type: "turn_terminal", turnId: "t", status: "completed" });
	expect((await next).value?.type).toBe("turn_terminal");
	source.end();
});

it("matches out-of-order replies without confusing agent requests with client ids, then escalates shutdown", async () => {
	const connection = acpProcess(
		process.execPath,
		[
			"-e",
			String.raw`
process.on('SIGTERM', () => {});
const calls = [];
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const message = JSON.parse(line);
 if (!message.method) return;
 calls.push(message);
 if (calls.length !== 2) return;
 send({jsonrpc:'2.0',id:calls[0].id,method:'session/request_permission',params:{}});
 send({jsonrpc:'2.0',method:'session/update',params:{progress:true}});
 for (const call of calls.toReversed()) send({jsonrpc:'2.0',id:call.id,result:{method:call.method}});
});
`,
		],
		process.cwd(),
		process.env,
		10,
		"acp-test-session",
	);
	let requests = 0;
	let updates = 0;
	connection.onRequest = async () => {
		requests++;
		return { outcome: { outcome: "cancelled" } };
	};
	connection.onNotification = () => {
		updates++;
	};
	try {
		const replies = await Promise.all([
			connection.call("first", {}),
			connection.call("second", {}),
		]);
		expect(replies).toEqual([{ method: "first" }, { method: "second" }]);
		expect(requests).toBe(1);
		expect(updates).toBe(1);
		expect(
			laneProcessIdentity(
				connection.child!.pid!,
				"devin:acp-test-session",
				process.cwd(),
			),
		).toBeDefined();
	} finally {
		await connection.stop();
	}
	expect(connection.child?.signalCode).toBe("SIGKILL");
});

it("keeps a confirmed cancellation from killing the next turn and cancels before shutdown", async () => {
	let finish: ((result: Record<string, unknown>) => void) | undefined;
	const calls: string[] = [];
	const connection: AcpConnection = {
		async call(method) {
			if (method === "initialize") return {};
			if (method === "session/new") return { sessionId: "successive" };
			return new Promise((resolve) => {
				finish = resolve;
			});
		},
		notify(method) {
			calls.push(method);
			finish?.({ stopReason: "cancelled" });
		},
		async stop() {
			calls.push("stop");
		},
	};
	const adapter = new AcpAgentAdapter(
		{ ...acpAgents.devin, cancelGraceMs: 10 },
		{ connect: () => connection },
	);
	const session = await adapter.openSession({
		cwd: "/fictional",
		settings: {},
	});
	await session.startTurn({ text: "first", marker: "first" });
	await session.interrupt!();
	await Bun.sleep(0);
	await session.startTurn({ text: "second", marker: "second" });
	await Bun.sleep(20);
	expect(calls).toEqual(["session/cancel"]);
	await Promise.all([adapter.shutdown(), adapter.shutdown()]);
	expect(calls).toEqual(["session/cancel", "session/cancel", "stop"]);
	const terminals = [];
	for await (const event of session.events)
		if (event.type === "turn_terminal") terminals.push(event.status);
	expect(terminals).toEqual(["interrupted", "interrupted"]);
});
