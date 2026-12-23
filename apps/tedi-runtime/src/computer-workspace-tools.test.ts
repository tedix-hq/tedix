import assert from "node:assert/strict";
import { asSchema } from "ai";
import {
	COMPUTER_ISOLATE_BACKEND_ID,
	createTediComputerTools,
} from "./computer-workspace-vfs";

type ExecCall = {
	command: string;
	options: {
		backend?: string;
		cwd?: string;
		output: { maxBytes: number; maxLines: number };
	};
};
const execCalls: ExecCall[] = [];
const workspace = {
	fs: {
		async mkdir() {},
		async find() {
			return [];
		},
		async grep() {
			return [];
		},
		async readFile() {
			return new ReadableStream<Uint8Array>();
		},
		async readdir() {
			return [];
		},
		async rm() {},
		async stat() {
			return {
				isDirectory: false,
				isFile: true,
				mode: 0o100644,
				mtime: 0,
				size: 0,
			};
		},
		async writeFile() {},
	},
	runtime: {
		async exec(command: string, options: ExecCall["options"]) {
			execCalls.push({ command, options });
			return {
				[Symbol.dispose]() {},
				async result() {
					return { exitCode: 0, stderr: "", stdout: "computer-ok\n" };
				},
			};
		},
	},
};

const tools = createTediComputerTools(workspace as never);
assert.deepEqual(
	Object.keys(tools).sort(),
	["delete", "edit", "exec", "find", "grep", "ls", "read", "write"],
	"Computer exposes the governed workspace tool vocabulary",
);

const exec = tools.exec as unknown as {
	execute: (
		input: { command: string; cwd?: string },
		options: unknown,
	) => Promise<Record<string, unknown>>;
};
const command = "printf '%s\\n' 'example; curl is a command name'";
const cwd = "/workspace/repo";
const result = await exec.execute({ command, cwd }, {});
assert.equal(execCalls.length, 1);
const call = execCalls[0]!;
assert.equal(call.command, command, "leave quoted text intact for the shell");
assert.equal(call.options.cwd, cwd);
assert.equal(call.options.backend, COMPUTER_ISOLATE_BACKEND_ID);
const { maxBytes, maxLines } = call.options.output;
assert.ok(maxBytes > 0 && maxBytes <= 65_536);
assert.ok(maxLines > 0 && maxLines <= 2_000);
assert.equal(result?.backend, COMPUTER_ISOLATE_BACKEND_ID);
assert.equal(result?.stdout, "computer-ok\n");
assert.deepEqual(structuredClone(result), result);
assert.equal(
	typeof (result as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator],
	"undefined",
	"exec must return a structured-cloneable terminal result across facets",
);

// Concurrent calls own different handles; releasing one must never dispose another.
const firstGate = Promise.withResolvers<void>();
const secondGate = Promise.withResolvers<void>();
const bothStarted = Promise.withResolvers<void>();
const disposedCommands: string[] = [];
let startedExecutions = 0;
const concurrentTools = createTediComputerTools({
	...workspace,
	runtime: {
		async exec(command: string) {
			if (++startedExecutions === 2) bothStarted.resolve();
			return {
				[Symbol.dispose]() {
					disposedCommands.push(command);
				},
				async result() {
					await (command === "first" ? firstGate.promise : secondGate.promise);
					if (command === "first") throw new Error("script failed");
					return { exitCode: 0, stdout: command, stderr: "" };
				},
			};
		},
	},
} as never);
const concurrentExec = concurrentTools.exec as typeof exec;
const first = concurrentExec.execute({ command: "first" }, {});
const second = concurrentExec.execute({ command: "second" }, {});
await bothStarted.promise;
secondGate.resolve();
assert.equal((await second).stdout, "second");
assert.deepEqual(disposedCommands, ["second"]);
firstGate.resolve();
assert.match(String((await first).error), /script failed/);
assert.deepEqual(disposedCommands, ["second", "first"]);

const execSchema = await asSchema(tools.exec!.inputSchema).jsonSchema;
assert.ok(execSchema.properties);
assert.equal("backend" in execSchema.properties, false);
