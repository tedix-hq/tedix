import { afterAll } from "bun:test";
import {
	chmodSync,
	mkdirSync,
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
	setTimeout(() => out({ type: "system", subtype: "init", session_id: id }), lose ? 4500 : 0);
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

function claudeFixture(): AdapterFixture {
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
	return {
		adapter: claudeAdapter({
			executable,
			env: { FAKE_CLAUDE_STATE: statePath, CLAUDE_CONFIG_DIR: config },
			stateDirectory: join(directory, "turns"),
			requestTimeoutMs: 3000,
			pollMs: 20,
		}),
		cwd: directory,
		model: "test",
		timeoutSetup: () => update((state) => void (state.slowSetup = true)),
		loseSendReply: () => update((state) => void (state.loseReply = true)),
		complete: () => update((state) => void (state.complete = true)),
		request: () => {},
		sends: () => read().sends,
		setups: () => read().setups,
	};
}

adapterConformance("claude-code", claudeFixture);
