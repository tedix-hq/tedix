import { afterAll, expect, it } from "bun:test";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	adapterConformance,
	type AdapterFixture,
} from "./agent-conformance.test-support";
import { AgentRuntime } from "./agent-runtime";
import { codexAdapter } from "./codex-agent-adapter";

const directories: string[] = [];
afterAll(() => {
	for (const directory of directories)
		rmSync(directory, { recursive: true, force: true });
});

// A stand-in for `codex app-server --stdio`. Every process shares one state file,
// so a later process sees turns an earlier one started.
const server = String.raw`
const { readFileSync, writeFileSync } = require("node:fs");
const path = process.env.FAKE_CODEX_STATE;
const read = () => JSON.parse(readFileSync(path, "utf8"));
const write = (state) => writeFileSync(path, JSON.stringify(state));
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("codex-cli 0.0.0"); process.exit(0); }
if (args[0] === "login") { console.log("Logged in"); process.exit(0); }
const out = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const owned = new Map();
let buffer = "";
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	const lines = buffer.split("\n");
	buffer = lines.pop();
	for (const line of lines) if (line.trim()) handle(JSON.parse(line));
});
process.stdin.on("end", () => process.exit(0));
function handle(message) {
	if (message.method === undefined) return;
	const reply = (result) => out({ id: message.id, result });
	const state = read();
	const params = message.params ?? {};
	if (message.method === "initialize") return reply({});
	if (message.method === "thread/start") {
		const id = "thread-" + (Object.keys(state.threads).length + 1);
		state.threads[id] = { turns: [] };
		write(state);
		const result = { thread: { id }, model: "test", modelProvider: "fake" };
		if (state.slowSetup) {
			state.slowSetup = false;
			write(state);
			return setTimeout(() => reply(result), 4000);
		}
		return reply(result);
	}
	if (message.method === "thread/resume") return reply({ thread: { id: params.threadId } });
	if (message.method === "thread/read") {
		const status = params.threadId === "subagent" && state.subagent === "idle" ? {type: "idle"} : {type: "active", activeFlags: []};
		return reply({ thread: { id: params.threadId, status } });
	}
	if (message.method === "thread/turns/list")
		return reply({ data: [...state.threads[params.threadId].turns].reverse(), nextCursor: null });
	if (message.method === "turn/start") {
		state.sends++;
		const turn = {
			id: "turn-" + state.sends,
			status: "inProgress",
			error: null,
			items: [{ type: "userMessage", id: "user-" + state.sends, clientId: params.clientUserMessageId, content: params.input }],
		};
		state.threads[params.threadId].turns.push(turn);
		const lose = state.loseReply;
		state.loseReply = false;
		write(state);
		owned.set(turn.id, params.threadId);
		out({ method: "turn/started", params: { threadId: params.threadId, turn: { id: turn.id } } });
		if (!lose) reply({ turn: { id: turn.id } });
		return;
	}
	if (message.method === "turn/interrupt") {
		const turn = state.threads[params.threadId].turns.find((row) => row.id === params.turnId);
		turn.status = "interrupted";
		write(state);
		return reply({});
	}
}
const announced = new Set();
let requested = false;
let collabSent = false;
setInterval(() => {
	const state = read();
	for (const [turnId, threadId] of owned) {
		const turn = state.threads[threadId].turns.find((row) => row.id === turnId);
		if (state.request && !requested && turn.status === "inProgress") {
			requested = true;
			out({ id: "approval-1", method: "item/commandExecution/requestApproval", params: { threadId, turnId } });
		}
		if (!state.request && requested) {
			requested = false;
			out({ method: "serverRequest/resolved", params: { threadId, requestId: "approval-1" } });
		}
		if (state.subagent === "running" && !collabSent && turn.status === "inProgress") {
			collabSent = true;
			const item = { id: "collab", type: "collabAgentToolCall", status: "completed", tool: "spawnAgent",
				receiverThreadIds: ["subagent"], agentsStates: { subagent: { status: "running" } } };
			turn.items.push(item);
			write(state);
			out({ method: "item/started", params: { threadId, turnId, item: { ...item, status: "inProgress" } } });
			out({ method: "item/completed", params: { threadId, turnId, item } });
		}
		if (turn.status === "inProgress") continue;
		if (announced.has(turnId)) continue;
		announced.add(turnId);
		for (const item of turn.items)
			if (item.type === "agentMessage")
				out({ method: "item/completed", params: { threadId, turnId, item } });
		out({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: turn.status, error: null, items: [] } } });
	}
}, 20);
`;

function codexFixture(): AdapterFixture & {
	subagent(status: "running" | "idle"): void;
} {
	const directory = mkdtempSync(join(tmpdir(), "codex-adapter-"));
	directories.push(directory);
	const statePath = join(directory, "state.json");
	const executable = join(directory, "codex");
	writeFileSync(join(directory, "server.js"), server);
	writeFileSync(
		executable,
		`#!/bin/sh\nexec "${process.execPath}" "${join(directory, "server.js")}" "$@"\n`,
	);
	chmodSync(executable, 0o755);
	type State = {
		threads: Record<string, { turns: Array<Record<string, unknown>> }>;
		sends: number;
		slowSetup: boolean;
		loseReply: boolean;
		request: boolean;
		subagent?: "running" | "idle";
	};
	const read = () => JSON.parse(readFileSync(statePath, "utf8")) as State;
	const update = (change: (state: State) => void) => {
		const state = read();
		change(state);
		writeFileSync(statePath, JSON.stringify(state));
	};
	writeFileSync(
		statePath,
		JSON.stringify({
			threads: {},
			sends: 0,
			slowSetup: false,
			loseReply: false,
			request: false,
		}),
	);
	return {
		adapter: codexAdapter({
			executable,
			env: { FAKE_CODEX_STATE: statePath },
			requestTimeoutMs: 3000,
			pollMs: 50,
			onRequest: () => true,
		}),
		cwd: directory,
		model: "test",
		timeoutSetup: () => update((state) => void (state.slowSetup = true)),
		loseSendReply: () => update((state) => void (state.loseReply = true)),
		complete: () =>
			update((state) => {
				for (const thread of Object.values(state.threads))
					for (const turn of thread.turns)
						if (turn.status === "inProgress") {
							turn.status = "completed";
							(turn.items as unknown[]).push({
								type: "agentMessage",
								id: `answer-${String(turn.id)}`,
								text: "Answer",
								phase: null,
							});
						}
			}),
		request: (pending) => update((state) => void (state.request = pending)),
		subagent: (status) => update((state) => void (state.subagent = status)),
		sends: () => read().sends,
		setups: () => Object.keys(read().threads).length,
	};
}

adapterConformance("codex", codexFixture);

it("keeps a Codex subagent open after spawn completes and resumes stall checks once it is idle", async () => {
	const host = codexFixture();
	const runtime = new AgentRuntime(host.adapter);
	const session = await runtime.openSession({
		cwd: host.cwd,
		model: host.model,
		settings: {},
	});
	const subagentOpened = Promise.withResolvers<void>();
	const stages: string[] = [];
	runtime.watchSession(session, {
		warnAfterMs: 70,
		onWarning: () => stages.push("warning"),
	});
	const result = (async () => {
		for await (const event of session.events) {
			if (event.type === "subagent" && event.status === "open")
				subagentOpened.resolve();
			if (event.type === "subagent" && event.status === "closed")
				stages.push("closed");
			if (event.type === "turn_terminal") return event.status;
		}
	})();
	const deadline = setTimeout(() => {
		host.complete();
		subagentOpened.reject(new Error("Codex did not report a subagent"));
	}, 2500);
	try {
		host.subagent("running");
		await runtime.startTurn(
			session,
			{ text: "brief", marker: "m" },
			async () => {},
		);
		await subagentOpened.promise;
		await Bun.sleep(240);
		expect(stages).toEqual([]);
		host.subagent("idle");
		expect(await result).toBe("interrupted");
		expect(stages).toEqual(["closed", "warning"]);
	} finally {
		clearTimeout(deadline);
		host.complete();
		await session.close();
		await result;
	}
});
