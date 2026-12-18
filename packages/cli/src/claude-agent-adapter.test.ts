import { afterAll, expect, it } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	adapterConformance,
	type AdapterFixture,
} from "./agent-conformance.test-support";
import type { AgentEvent, AgentSession } from "./agent-adapter";
import { AgentRuntime } from "./agent-runtime";
import { claudeAdapter } from "./claude-agent-adapter";

const directories: string[] = [];
afterAll(() => {
	for (const directory of directories)
		rmSync(directory, { recursive: true, force: true });
});

// A stand-in for one `claude -p` turn. It keeps a native transcript, so the
// adapter must choose --session-id for a new session and --resume after.
const cli = String.raw`
const { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } = require("node:fs");
const { join } = require("node:path");
const path = process.env.FAKE_CLAUDE_STATE;
const read = () => JSON.parse(readFileSync(path, "utf8"));
const write = (state) => writeFileSync(path, JSON.stringify(state));
const args = process.argv.slice(2);
if (args[0] === "--version") {
	const state = read();
	if (state.slowSetup) {
		state.slowSetup = false;
		write(state);
		setTimeout(() => process.exit(0), 5000);
	} else {
		state.setups++;
		write(state);
		console.log("2.0.0 (Claude Code)");
	}
	return;
}
if (args[0] === "auth") { console.log(JSON.stringify({ loggedIn: true })); return; }
const flag = (name) => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
const id = flag("--session-id") ?? flag("--resume");
const transcript = join(process.env.CLAUDE_CONFIG_DIR, "projects", "fake", id + ".jsonl");
if (flag("--resume") ? !existsSync(transcript) : existsSync(transcript)) {
	console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "wrong session flag" }));
	process.exit(1);
}
let brief = "";
process.stdin.on("data", (chunk) => (brief += chunk));
process.stdin.on("end", () => {
	mkdirSync(join(process.env.CLAUDE_CONFIG_DIR, "projects", "fake"), { recursive: true });
	appendFileSync(transcript, JSON.stringify({ type: "user", message: { content: brief } }) + "\n");
	const state = read();
	state.sends++;
	const lose = state.loseReply;
	state.loseReply = false;
	write(state);
	const out = (message) => process.stdout.write(JSON.stringify(message) + "\n");
	if (lose) process.stderr.write("Turn received without confirmation\n");
	else out({ type: "system", subtype: "init", session_id: id });
	if (state.crash) {
		setTimeout(() => {
			process.stderr.write("starting\nError: native module crashed\n");
			process.exit(3);
		}, 50);
		return;
	}
	const timer = setInterval(() => {
		const state = read();
		if (!state.complete) return;
		state.complete = false;
		write(state);
		clearInterval(timer);
		out({ type: "assistant", message: { content: [{ type: "text", text: "Answer" }] } });
		out({ type: "result", subtype: "success", is_error: false, result: "Answer", usage: { input_tokens: 3, output_tokens: 1 } });
	}, 20);
});
`;

function claudeFixture(): AdapterFixture & {
	crash(): void;
	loseSendReply(disconnect?: () => void): void;
	stderr: Buffer[];
} {
	const directory = mkdtempSync(join(tmpdir(), "claude-adapter-"));
	directories.push(directory);
	const statePath = join(directory, "state.json");
	const executable = join(directory, "claude");
	const config = join(directory, "config");
	mkdirSync(config);
	writeFileSync(join(directory, "cli.js"), `(() => {${cli}})();`);
	writeFileSync(
		executable,
		`#!/bin/sh\nexec "${process.execPath}" "${join(directory, "cli.js")}" "$@"\n`,
	);
	chmodSync(executable, 0o755);
	type State = {
		sends: number;
		setups: number;
		slowSetup: boolean;
		loseReply: boolean;
		complete: boolean;
		crash?: boolean;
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
			sends: 0,
			setups: 0,
			slowSetup: false,
			loseReply: false,
			complete: false,
		}),
	);
	const stderr: Buffer[] = [];
	let disconnectAfterSend: (() => void) | undefined;
	return {
		stderr,
		crash: () => update((state) => void (state.crash = true)),
		adapter: claudeAdapter({
			onStderr: (chunk) => {
				stderr.push(chunk);
				disconnectAfterSend?.();
				disconnectAfterSend = undefined;
			},
			executable,
			env: { FAKE_CLAUDE_STATE: statePath, CLAUDE_CONFIG_DIR: config },
			stateDirectory: join(directory, "turns"),
			requestTimeoutMs: 3000,
			pollMs: 20,
		}),
		cwd: directory,
		model: "test",
		timeoutSetup: () => update((state) => void (state.slowSetup = true)),
		loseSendReply: (disconnect?: () => void) => {
			disconnectAfterSend = disconnect;
			update((state) => void (state.loseReply = true));
		},
		complete: () => update((state) => void (state.complete = true)),
		request: () => {},
		sends: () => read().sends,
		setups: () => read().setups,
	};
}

adapterConformance("claude-code", claudeFixture);

async function terminal(session: AgentSession) {
	const events = session.events[Symbol.asyncIterator]();
	for (;;) {
		const { done, value } = await events.next();
		if (done) throw new Error("Stream ended without a terminal");
		if (value.type === "turn_terminal") return value;
	}
}

it("ends an unconfirmed Claude turn, signals the child and permits another turn", async () => {
	const host = claudeFixture();
	const runtime = new AgentRuntime(host.adapter);
	const session = await runtime.openSession({
		cwd: host.cwd,
		model: host.model,
		settings: {},
	});
	try {
		const marker = "marker:confirmation-timeout";
		host.loseSendReply();
		await runtime.startTurn(session, { text: "hold", marker }, async () => {});
		const { sessionId } = session.snapshot();
		const turns = join(host.cwd, "turns", sessionId);
		let record: string | undefined;
		for (let waited = 0; waited < 1000 && !record; waited += 20) {
			record = readdirSync(turns).find((name) => name.endsWith(".exit"));
			if (!record) await Bun.sleep(20);
		}
		expect(record).toBeDefined();
		expect(
			JSON.parse(readFileSync(join(turns, record!), "utf8")),
		).toMatchObject({
			signal: "SIGTERM",
		});
		expect(await terminal(session)).toMatchObject({
			status: "failed",
			failure: {
				kind: "unavailable",
				message: "Claude Code did not confirm the turn",
			},
		});
		expect(await session.recover(marker)).toBe("delivered");
		await runtime.startTurn(
			session,
			{ text: "answer again", marker: "marker:after-timeout" },
			async () => {},
		);
		host.complete();
		expect(await terminal(session)).toMatchObject({ status: "completed" });
	} finally {
		await session.interrupt?.();
		await session.close();
	}
}, 10_000);

it("names the exit status and last stderr line when Claude exits without a result", async () => {
	const host = claudeFixture();
	const runtime = new AgentRuntime(host.adapter);
	const session = await runtime.openSession({
		cwd: host.cwd,
		model: host.model,
		settings: {},
	});
	try {
		host.crash();
		await runtime.startTurn(
			session,
			{ text: "work", marker: "marker:crash" },
			async () => {},
		);
		const event = (await terminal(session)) as Extract<
			AgentEvent,
			{ status: "failed" }
		>;
		expect(event.status).toBe("failed");
		expect(event.failure.message).toBe(
			"Claude exited without a result: Claude Code crashed (exit code 3); last stderr: Error: native module crashed",
		);
		expect(Buffer.concat(host.stderr).toString()).toContain("starting");
	} finally {
		await session.close();
	}
}, 25_000);

it("lets a turn whose process a runner restart stopped be continued, not failed", async () => {
	const host = claudeFixture();
	const runtime = new AgentRuntime(host.adapter);
	const session = await runtime.openSession({
		cwd: host.cwd,
		model: host.model,
		settings: {},
	});
	let saved = session.snapshot();
	await runtime.startTurn(
		session,
		{ text: "work", marker: "marker:restart-stop" },
		async (snapshot) => void (saved = snapshot),
	);
	const turns = join(host.cwd, "turns", saved.sessionId);
	const pidFile = readdirSync(turns).find((name) => name.endsWith(".pid"))!;
	const pid = Number(readFileSync(join(turns, pidFile), "utf8"));
	// The old runner is gone; the new one stops the process it left behind.
	await session.close();
	process.kill(-pid, "SIGKILL");
	// Only a live runner records the exit; the restarted one never saw it.
	for (let waited = 0; waited < 5000; waited += 20) {
		const record = readdirSync(turns).find((name) => name.endsWith(".exit"));
		if (record) {
			rmSync(join(turns, record));
			break;
		}
		await new Promise((done) => setTimeout(done, 20));
	}
	const resumed = await new AgentRuntime(host.adapter).openSession({
		cwd: host.cwd,
		model: host.model,
		settings: {},
		resume: JSON.parse(JSON.stringify(saved)),
	});
	try {
		expect(await resumed.recover("marker:restart-stop")).toBe("delivered");
		const event = await terminal(resumed);
		expect(event).toMatchObject({ status: "interrupted", recovered: true });
	} finally {
		await resumed.close();
	}
}, 25_000);
