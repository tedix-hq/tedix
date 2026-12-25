import { afterEach, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MACHINE_TERMINAL_IDLE_MS } from "@tedix/api-contract/schemas/machine-constants";
import {
	TERMINAL_OUTPUT_MAX_BYTES,
	terminalOutputCut,
	terminalText,
} from "./machine-terminal-output";
import { createMachineTerminals } from "./machine-terminals";
import { answerMachineToolCall } from "./machine-tools-loop";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

/**
 * Stands in for the terminal program, which only a macOS build carries. It
 * keeps its terminals in a file, so they stay between two starts, and echoes
 * what is typed. Typing "lose" makes it die before it answers.
 */
const DAEMON = `#!${process.execPath}
const fs = require("node:fs");
const file = process.env.FAKE_TERMINALS;
const load = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
const save = (all) => fs.writeFileSync(file, JSON.stringify(all));
const attached = new Map();
const send = (type, id, json, payload = "") => {
	const text = Buffer.from(JSON.stringify(json)), bytes = Buffer.from(payload), head = Buffer.alloc(13);
	head.writeUInt32BE(9 + text.length + bytes.length, 0); head.writeUInt8(type, 4);
	head.writeUInt32BE(id, 5); head.writeUInt32BE(text.length, 9);
	fs.writeSync(1, Buffer.concat([head, text, bytes]));
};
const append = (kept, text) => {
	const all = load(), one = all.find((t) => t.id === kept), offset = one.output.length;
	one.output += text; one.end = one.output.length; save(all);
	return offset;
};
const answer = (id, { op, ...input }, payload) => {
	const all = load();
	if (op === "hello") return send(2, id, { protocol: 1, features: ["keptPty"] });
	if (op === "ptyList") return send(2, id, { terminals: all });
	if (op === "pty") {
		const kept = "kept" + all.length;
		save([...all, { id: kept, tag: input.keep.tag, startedAt: Date.now(), end: 2, exitCode: null, output: "$ ", cwd: input.cwd }]);
		send(4, id, { kind: "started", kept });
		return send(4, id, { kind: "output", offset: 0 }, "$ ");
	}
	if (op === "ptyAttach") {
		attached.set(id, input.id);
		const { output } = all.find((t) => t.id === input.id);
		send(4, id, { kind: "attached", from: input.from, skipped: 0, end: output.length });
		if (output.length > input.from) send(4, id, { kind: "output", offset: input.from }, output.slice(input.from));
		return;
	}
	if (op === "ptyWrite") {
		if (payload.startsWith("lose")) process.exit(1);
		send(2, id, {});
		return send(4, input.target, { kind: "output", offset: append(attached.get(input.target), payload) }, payload);
	}
	if (op === "ptyForeground") return send(2, id, { kind: "program" });
	if (op === "ptyClose") { save(all.filter((t) => t.id !== input.id)); return send(2, id, {}); }
};
fs.writeSync(1, "noise\\nPI-ENV " + process.argv[4] + "\\n");
let buffered = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
	buffered = Buffer.concat([buffered, chunk]);
	while (buffered.length >= 13 && buffered.length >= buffered.readUInt32BE(0) + 4) {
		const end = buffered.readUInt32BE(0) + 4, json = 13 + buffered.readUInt32BE(9);
		const type = buffered.readUInt8(4), id = buffered.readUInt32BE(5);
		const input = JSON.parse(buffered.subarray(13, json).toString()), payload = buffered.subarray(json, end).toString();
		buffered = buffered.subarray(end);
		if (type === 1) answer(id, input, payload);
	}
});
process.stdin.on("end", () => process.exit(0));
`;

function machine() {
	const root = mkdtempSync(join(tmpdir(), "tedix-terminals-"));
	roots.push(root);
	const daemon = join(root, "daemon");
	const state = join(root, "terminals.json");
	writeFileSync(daemon, DAEMON, { mode: 0o700 });
	/** A runner process: a new one knows nothing the old one held in memory. */
	const runner = () => {
		const terminals = createMachineTerminals({
			configDir: root,
			home: root,
			socketDir: root,
			daemon,
			env: { ...process.env, FAKE_TERMINALS: state },
		});
		const handlers = terminals.handlers(async () => root);
		const call = (
			tool: string,
			input: Record<string, unknown>,
			tedi = "tedi-1",
			callId: string = crypto.randomUUID(),
		) =>
			answerMachineToolCall(handlers, tool, input, {
				callId,
				requestedBy: { type: "tedi", id: tedi },
			});
		const open = async (tedi = "tedi-1") => {
			const terminal = crypto.randomUUID();
			expect(await call("terminal_open", {}, tedi, terminal)).toMatchObject({
				ok: true,
				result: expect.stringContaining(`terminal: ${terminal}`),
			});
			return terminal;
		};
		return { terminals, call, open };
	};
	const typed = () =>
		(JSON.parse(readFileSync(state, "utf8")) as { output: string }[]).map(
			(terminal) => terminal.output,
		);
	return { root, runner, typed };
}
const failure = (error: string) => ({
	ok: false,
	error: expect.stringContaining(error),
});

test("only the one who opened a terminal uses it, also after a runner restart, under the command rules", async () => {
	const { runner, typed } = machine();
	const terminal = await runner().open();
	const { call, terminals } = runner();
	await terminals.reconcile();
	expect(await terminals.ids()).toEqual([terminal]);
	expect(
		await call("terminal_write", { terminal, text: "ls\npwd" }),
	).toMatchObject({ ok: true });
	expect(await call("terminal_read", { terminal, offset: 2 })).toMatchObject({
		ok: true,
		result: expect.stringContaining("next offset: 9\noutput:\nls\npwd"),
	});
	for (const [tool, input] of [
		["terminal_read", {}],
		["terminal_write", { text: "ls" }],
		["terminal_close", {}],
	] as const)
		expect(await call(tool, { terminal, ...input }, "tedi-2")).toMatchObject(
			failure("Terminal not found"),
		);
	for (const text of [
		"sudo ls",
		"git push",
		"cat ~/.tedix/config.json",
		"ls\ncat ~/.ssh/id_ed25519",
	])
		expect(await call("terminal_write", { terminal, text })).toMatchObject(
			failure("Refused: "),
		);
	expect(await call("terminal_open", { command: "sudo -s" })).toMatchObject(
		failure("Refused: "),
	);
	expect(typed()).toEqual(["$ ls\rpwd\r"]);
});

test("a write the terminal never confirmed is reported as unknown and typed once at most", async () => {
	const { runner, typed } = machine();
	const { call, open } = runner();
	const terminal = await open();
	expect(
		await call("terminal_write", { terminal, text: "lose" }),
	).toMatchObject(failure("Unknown whether this was typed"));
	expect(typed()).toEqual(["$ "]);
});

test("terminals are limited per requester and closed when idle or when the server says so", async () => {
	const { root, runner } = machine();
	const { call, open, terminals } = runner();
	const [first, second, third] = [await open(), await open(), await open()];
	expect(await call("terminal_open", {})).toMatchObject(
		failure("You already have 3 open terminals here"),
	);
	const other = await open("tedi-2");
	const idle = new Date(Date.now() - MACHINE_TERMINAL_IDLE_MS - 1_000);
	utimesSync(join(root, "machine-terminals", first), idle, idle);
	await terminals.sweep();
	expect((await terminals.ids()).sort()).toEqual([second, third, other].sort());
	await terminals.close([other]);
	expect(
		await call("terminal_read", { terminal: other }, "tedi-2"),
	).toMatchObject(failure("no longer open"));
	await terminals.sweep(true);
	expect(await terminals.ids()).toEqual([]);
	expect(existsSync(join(root, "machine-terminals", second))).toBe(false);
});

test("reads continue without losing or garbling a character", () => {
	const lines = Buffer.from("zwölf €\u001b[31m rot\u001b[0m\r\n".repeat(3_000));
	let at = 0;
	let text = "";
	while (at < lines.length) {
		const cut = terminalOutputCut(lines.subarray(at), false);
		expect(cut).toBeGreaterThan(0);
		expect(cut).toBeLessThanOrEqual(TERMINAL_OUTPUT_MAX_BYTES);
		text += terminalText(lines.subarray(at, at + cut));
		at += cut;
	}
	expect(text).toBe("zwölf € rot\n".repeat(3_000));
	// Half a character and half a color code wait for the rest.
	expect(terminalOutputCut(Buffer.from("€").subarray(0, 2), false)).toBe(0);
	expect(terminalOutputCut(Buffer.from("ok\u001b[3"), false)).toBe(2);
	expect(terminalOutputCut(Buffer.from("ok\u001b[3"), true)).toBe(5);
});
