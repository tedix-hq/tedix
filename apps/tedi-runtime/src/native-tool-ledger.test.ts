import assert from "node:assert/strict";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import { tool } from "ai";
import { z } from "zod";
import { ComputerEnvironmentController } from "./computer-environment";
import { createComputerEnvironmentTools } from "./computer-environment-tools";
import {
	NativeToolHookCalls,
	NativeToolLedger,
	nativeExecutionResultPreview,
} from "./native-tool-ledger";

// A real Computer exec translates workstation receipt tails into ledger streams.
const persistence = {
	artifactWriteStatus: { status: "failed", error: "write-rejected" },
	artifactRowPersistence: { status: "failed", error: "row-rejected" },
	workstationEvidencePersistence: { status: "failed", error: "lease-rejected" },
};
const retainedRef = "r2://retained/receipt.json";
const stdout = `OUT_HEAD${'"\u0000'.repeat(400)}OUT_TAIL`;
const stderr = `ERR_HEAD${"\\n😀".repeat(800)}ERR_TAIL`;
const workstationReceipt = {
	ok: true,
	terminal: true,
	exitCode: 2,
	stdoutTail: stdout,
	stderrTail: stderr,
	...persistence,
	artifactRefs: [retainedRef],
	context: { audit: "audit-only" },
};
const values = new Map<string, unknown>();
const store = {
	delete: async (key: string) => values.delete(key),
	get: async <T>(key: string) => values.get(key) as T | undefined,
	put: async <T>(key: string, value: T) => {
		values.set(key, value);
	},
};
const startedCommands: string[] = [];
const workstation = {
	close: async () => ({ ok: true }),
	open: async () => ({ ok: true, leaseId: "lease-1" }),
	status: async () => ({
		ok: true,
		readiness: { toolsReady: true, repoReady: true },
		repoSync: { workdir: "/home/tedi/workstation/repo" },
	}),
	files: async () => ({ ok: true }),
	start: async (_environment: unknown, input: { command: string }) => {
		startedCommands.push(input.command);
		return { ok: true };
	},
	wait: async () => workstationReceipt,
	cancel: async () => ({ ok: true, terminal: true, canceled: true }),
};
const controller = new ComputerEnvironmentController(
	store,
	"scope-a",
	workstation as never,
);
await controller.open("shell");

const native = {
	exec: tool({
		inputSchema: z.object({ command: z.string() }),
		execute: async () => ({ stdout: "scratch" }),
	}),
};
const published: TediRuntimeEvent[] = [];
const ledger = new NativeToolLedger(async (event) => {
	published.push(event);
});
const context = {
	tediId: "tedi-1",
	runId: "run-1",
	conversationId: "cto:agent:main:main",
};
const tools = createComputerEnvironmentTools(native, controller);

const execInput = {
	command: "bun run test:run",
	env: { API_TOKEN: "sk_live_abcdef123456" },
};
await ledger.observe(
	context,
	{ name: "exec", callId: "call-1", args: execInput },
	() =>
		tools.exec!.execute!(execInput, {
			toolCallId: "call-1",
			messages: [],
			context: undefined,
		}),
);
assert.equal(startedCommands.length, 1);
assert.ok(startedCommands[0]!.includes(execInput.command));

assert.deepEqual(
	published.map(({ kind }) => kind),
	["tool.started", "tool.completed"],
);
const [started, completed] = published;
assert.equal(started!.conversationId, context.conversationId);
assert.equal(started!.payload!.name, "exec");
assert.deepEqual(started!.payload!.arguments, {
	command: execInput.command,
	env: { API_TOKEN: "__TEDIX_REDACTED__" },
});
assert.ok(completed!.sequence! > started!.sequence!);
assert.equal(completed!.payload!.ok, true);
assert.equal(completed!.payload!.exitCode, 2);
assert.ok(
	!("result" in completed!.payload!) && !("data" in completed!.payload!),
	"a command transcript must not become the delegated child's answer",
);
const preview = completed!.payload!.resultPreview as Record<string, unknown>;
assert.ok(JSON.stringify(preview).length <= 1_024);
assertExcerpt(preview.stdout, stdout, "OUT_HEAD", "OUT_TAIL");
assertExcerpt(preview.stderr, stderr, "ERR_HEAD", "ERR_TAIL");
for (const [key, value] of Object.entries(persistence)) {
	assert.deepEqual(preview[key], value);
}
assert.deepEqual(preview.artifactRefs, [retainedRef]);
assert.ok(!JSON.stringify(preview).includes("audit-only"));

// Anonymous calls must pair their rows without sharing an ID across calls.
const anonymousCall = { name: "write", callId: "", args: {} };
await ledger.observe(context, anonymousCall, async () => ({ ok: true }));
const anonymousStart = published.at(-2)!;
assert.equal(anonymousStart.kind, "tool.started");
assert.equal(
	published.at(-1)!.id,
	anonymousStart.id.replace(/\.started$/, ".completed"),
);
const thrown = new Error("disk full");
await assert.rejects(
	ledger.observe(context, anonymousCall, async () => {
		throw thrown;
	}),
	(error) => error === thrown,
);
const failedStart = published.at(-2)!;
assert.notEqual(failedStart.id, anonymousStart.id);
assert.equal(published.at(-1)!.kind, "tool.failed");
assert.equal(
	published.at(-1)!.id,
	failedStart.id.replace(/\.started$/, ".failed"),
);
assert.equal(published.at(-1)!.payload!.error, "disk full");

// A structured failure completes the call but reports an unsuccessful outcome.

await ledger.observe(
	context,
	{ name: "exec", callId: "call-4", args: { command: "ls" } },
	async () => ({ ok: false, error: "Execution does not belong" }),
);
assert.equal(published.at(-1)!.kind, "tool.completed");
assert.equal(published.at(-1)!.payload!.ok, false);
assert.equal(published.at(-1)!.payload!.error, "Execution does not belong");

// MCP tools write their own rows; unbound calls have no run to record against.

const before = published.length;
await ledger.observe(
	context,
	{
		name: "tedix_mcp_code",
		callId: "call-5",
		args: { code: "async () => 1" },
	},
	async () => "core ledgers this itself",
);
await ledger.observe(
	null,
	{ name: "exec", callId: "call-6", args: { command: "true" } },
	async () => ({ ok: true }),
);
assert.equal(
	published.length,
	before,
	"no rows for MCP tools or unbound turns",
);

const hookCalls = new NativeToolHookCalls();
const pendingWrite = {
	name: "write",
	callId: "hook-call",
	args: { secret: "do-not-retain" },
};
hookCalls.begin(context, pendingWrite);
hookCalls.begin(
	{ ...context, runId: "run-parallel" },
	{ name: "read", callId: "hook-call", args: {} },
);
const parallelCall = hookCalls.take("run-parallel", "hook-call");
assert.equal(parallelCall?.call.name, "read");
assert.equal(hookCalls.take("run-parallel", "hook-call"), null);
assert.deepEqual(hookCalls.take(context.runId, "hook-call")?.call, {
	name: "write",
	callId: "hook-call",
});
hookCalls.begin(context, pendingWrite);
hookCalls.clearRun(context.runId);
assert.equal(
	hookCalls.take(context.runId, "hook-call"),
	null,
	"terminal cleanup prevents a later turn from consuming a stale call id",
);

function assertExcerpt(
	value: unknown,
	text: string,
	headMarker: string,
	tailMarker: string,
) {
	const { head, tail, omittedChars } = value as {
		head: string;
		tail: string;
		omittedChars: number;
	};
	assert.ok(head.startsWith(headMarker) && text.startsWith(head));
	assert.ok(tail.endsWith(tailMarker) && text.endsWith(tail));
	assert.equal(omittedChars, text.length - head.length - tail.length);
}

// The tail of a clipped stream must not expose the end of a bearer token.
const secret = "a".repeat(2_000);
const log = `BEGIN ${"log line ".repeat(200)}Bearer `;
const redactedReceipt = nativeExecutionResultPreview({
	stdout: `${log}${secret} END`,
	stderr: "short stream stays whole",
	artifactWriteStatus: {
		status: "failed",
		credentials: { password: secret },
	},
}) as Record<string, unknown>;
assertExcerpt(
	redactedReceipt.stdout,
	`${log}__TEDIX_REDACTED__ END`,
	"BEGIN ",
	"Bearer __TEDIX_REDACTED__ END",
);
assert.deepEqual(redactedReceipt.stderr, {
	text: "short stream stays whole",
	omittedChars: 0,
});
assert.deepEqual(redactedReceipt.artifactWriteStatus, {
	status: "failed",
	credentials: "__TEDIX_REDACTED__",
});

const oversizedRef = nativeExecutionResultPreview({
	...persistence,
	exitCode: 1,
	artifactRefs: [retainedRef, `r2://retained/${"r".repeat(3_000)}`],
}) as Record<string, unknown>;
assert.deepEqual(oversizedRef, {
	...persistence,
	exitCode: 1,
	omittedFields: ["artifactRefs"],
	incomplete: true,
});

// Observing an unreadable receipt must neither lose the result nor replay it.
const unreadableReceipt = {
	get exitCode(): number {
		throw new Error("getter failed");
	},
};
let executions = 0;
assert.strictEqual(
	await ledger.observe(
		context,
		{ name: "read_execution", callId: "unreadable", args: {} },
		async () => {
			executions++;
			return unreadableReceipt;
		},
	),
	unreadableReceipt,
);
assert.equal(executions, 1);
assert.equal(published.at(-1)!.kind, "tool.completed");
assert.deepEqual(published.at(-1)!.payload!.resultPreview, {
	exitCode: { redactionFailed: true },
});

await ledger.observe(
	context,
	{ name: "record_artifact", callId: "artifact-produced", args: {} },
	async () => ({ ok: true, artifactId: "artifact-1" }),
);
assert.deepEqual(published.at(-1)?.payload?.producedArtifactIds, [
	"artifact-1",
]);
await ledger.observe(
	context,
	{ name: "some_provider_tool", callId: "artifact-forged", args: {} },
	async () => ({ ok: true, artifactId: "artifact-2" }),
);
assert.equal(published.at(-1)?.payload?.producedArtifactIds, undefined);
