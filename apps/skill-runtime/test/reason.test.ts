import assert from "node:assert/strict";
import { test } from "bun:test";
import {
	parseCapabilityManifest,
	readPinnedCapabilityManifest,
} from "@tedix/api-contract/utils/skill-manifest";
import {
	AskRequestSchema,
	awaitReasonTurn,
	buildReasonSessionKey,
	callIdentity,
	extractReasonModelIdentity,
	extractReasonText,
	PLATFORM_REASON_MANIFEST,
	resolveReasonBudget,
} from "../src/reason-core";

test.each([
	{ manifest: {}, enabled: false, maxCalls: 0 },
	{ manifest: { reason: false }, enabled: false, maxCalls: 0 },
	{
		manifest: { reason: { enabled: false, maxCalls: 3 } },
		enabled: false,
		maxCalls: 0,
	},
	{ manifest: { reason: true }, enabled: true, maxCalls: 8 },
	{ manifest: { reason: { maxCalls: -5 } }, enabled: true, maxCalls: 8 },
	{ manifest: { reason: { maxCalls: "3" } }, enabled: true, maxCalls: 8 },
	{ manifest: { reason: { maxCalls: 100_000 } }, enabled: true, maxCalls: 64 },
])(
	"resolves the reasoning budget for $manifest",
	({ manifest, enabled, maxCalls }) => {
		assert.deepEqual(resolveReasonBudget(manifest), { enabled, maxCalls });
	},
);

test.each([
	[0, 0],
	[0.999, 0],
	[2.9, 2],
])(
	"keeps a declared %s call budget at %s through a pinned snapshot",
	(declared, maxCalls) => {
		const manifest = parseCapabilityManifest(`---
capabilities:
  reason:
    maxCalls: ${declared}
---
`);
		const pinned = readPinnedCapabilityManifest(manifest);
		assert.ok(pinned);
		assert.deepEqual(resolveReasonBudget(pinned), { enabled: true, maxCalls });
	},
);

test("the platform reasoning grant allows only the synthesis tool and no network", () => {
	assert.deepEqual(PLATFORM_REASON_MANIFEST.mcp, { tedi: ["run_tedi_turn"] });
	assert.equal(PLATFORM_REASON_MANIFEST.network, false);
});

test("a retry reuses its call identity while distinct calls get isolated sessions", () => {
	const step = { stepName: "judge", stepCount: 0, attempt: 1, phase: "do" };
	const identity = callIdentity("run-1", "a", step);
	const session = buildReasonSessionKey(identity);
	assert.match(session, /^workflow:synth:/);
	assert.equal(callIdentity("run-1", "a", { ...step, attempt: 7 }), identity);
	assert.notEqual(
		buildReasonSessionKey(callIdentity("run-1", "b", step)),
		session,
	);
	assert.notEqual(
		callIdentity("run-1", "a", { ...step, stepCount: 1 }),
		identity,
	);
	assert.notEqual(callIdentity("run-2", "a", step), identity);
});

test("reason requests require a nonempty prompt and accept an inert fan-out key", () => {
	assert.equal(AskRequestSchema.safeParse({ prompt: "" }).success, false);
	assert.equal(
		AskRequestSchema.safeParse({ prompt: "q", key: "refute-1.a_B" }).success,
		true,
	);
});

test.each(["../escape", "x".repeat(65)])(
	"rejects an unsafe artifact key: %s",
	(key) => {
		assert.equal(
			AskRequestSchema.safeParse({ prompt: "q", key }).success,
			false,
		);
	},
);

const pending = {
	ok: true,
	run_id: "synthesis-run",
	session_key: "workflow:synth:example",
	assistant: null,
	pending: true,
};
const settled = {
	...pending,
	pending: undefined,
	assistant: { role: "assistant", content: '{"purpose":"A useful project"}' },
};
const taskPending = {
	ok: true,
	accepted: true,
	pending: true,
	assistant: null,
	task: { id: "tedi:tedi-1:synthesis-run", pollWith: "tasks/get" },
};

function fakeClock() {
	let elapsed = 0;
	return {
		now: () => elapsed,
		sleep: async (ms: number) => {
			elapsed += ms;
		},
	};
}

test("recovers an enveloped run receipt and returns the unwrapped terminal reply", async () => {
	let calls = 0;
	const result = await awaitReasonTurn(
		pending.session_key,
		async () => ({
			__tedixMcpResult: true,
			value: ++calls === 1 ? pending : settled,
		}),
		fakeClock(),
	);
	assert.deepEqual(result, settled);
});

test("task-only recovery keeps a fixed deadline across pending replies", async () => {
	const clock = fakeClock();
	await assert.rejects(
		awaitReasonTurn(pending.session_key, async () => taskPending, {
			...clock,
			timeoutMs: 5_000,
		}),
		/REASON_TURN_TIMEOUT/,
	);
	assert.equal(clock.now(), 5_000);
});

test.each([
	{ label: "run", first: pending, next: { ...settled, run_id: "other" } },
	{
		label: "session",
		first: pending,
		next: { ...settled, session_key: "other" },
	},
	{
		label: "task",
		first: taskPending,
		next: {
			...taskPending,
			task: { ...taskPending.task, id: "tedi:other:run" },
		},
	},
])("recovery rejects a changed $label identity", async ({ first, next }) => {
	let calls = 0;
	await assert.rejects(
		awaitReasonTurn(
			pending.session_key,
			async () => (++calls === 1 ? first : next),
			fakeClock(),
		),
		/REASON_TURN_IDENTITY_CHANGED/,
	);
});

test.each([
	{ label: "another session", receipt: { ...pending, session_key: "other" } },
	{ label: "no acceptance", receipt: { ...taskPending, accepted: false } },
	{
		label: "partial answer",
		receipt: { ...taskPending, assistant: { content: "incomplete" } },
	},
	{
		label: "unrelated task",
		receipt: {
			...taskPending,
			task: { ...taskPending.task, id: "unrelated:task" },
		},
	},
])("rejects an invalid pending receipt: $label", async ({ receipt }) => {
	await assert.rejects(
		awaitReasonTurn(pending.session_key, async () => receipt),
		/REASON_PENDING_RECEIPT_INVALID/,
	);
});

test.each([
	{
		label: "direct",
		receipt: { ok: false, error: "provider failed", text: "stale answer" },
	},
	{
		label: "wrapped",
		receipt: {
			result: {
				ok: false,
				error: "provider failed",
				assistant: { content: "partial" },
			},
		},
	},
])(
	"a $label terminal failure cannot supply a successful vote",
	({ receipt }) => {
		assert.throws(
			() => extractReasonText(receipt),
			/REASON_TURN_FAILED.*provider failed/,
		);
	},
);

test("normalizes a wrapped answer and model identity, and treats blank text as empty", () => {
	const identity = { provider: "example-provider", model: "small-review" };
	const reply = { result: { ...settled, model_identity: identity } };
	assert.equal(extractReasonText(reply), settled.assistant.content);
	assert.deepEqual(extractReasonModelIdentity(reply), identity);
	assert.equal(extractReasonText({ assistant: { content: "  " } }), "");
	assert.equal(
		extractReasonModelIdentity({ model_identity: { ...identity, model: 17 } }),
		null,
	);
});

test("a hung initial dispatch is bounded without dispatching another turn", async () => {
	let calls = 0;
	await assert.rejects(
		awaitReasonTurn(
			pending.session_key,
			() => {
				calls++;
				return new Promise(() => {});
			},
			{ totalTimeoutMs: 10 },
		),
		/REASON_TURN_TIMEOUT/,
	);
	assert.equal(calls, 1);
});

test("a recovery dispatch cannot overrun the fixed pending deadline", async () => {
	let calls = 0;
	await assert.rejects(
		awaitReasonTurn(
			pending.session_key,
			async () => {
				calls++;
				return calls === 1 ? pending : new Promise(() => {});
			},
			{ timeoutMs: 20, sleep: async () => {} },
		),
		/REASON_TURN_TIMEOUT/,
	);
	assert.equal(calls, 2);
});

test("pending recovery and late terminal replies share the outer RPC budget", async () => {
	const clock = fakeClock();
	let calls = 0;
	await assert.rejects(
		awaitReasonTurn(
			pending.session_key,
			async () => {
				calls++;
				await clock.sleep(180_000);
				return calls === 1 ? taskPending : settled;
			},
			clock,
		),
		/REASON_TURN_TIMEOUT/,
	);
	assert.equal(calls, 2);
});

test("terminal task failures preserve the bridge error without retrying", async () => {
	let calls = 0;
	const failure = new Error(
		"MCP_TASK_FAILED: example task failed: empty_assistant_message",
	);
	await assert.rejects(
		awaitReasonTurn(pending.session_key, async () => {
			calls++;
			throw failure;
		}),
		(error) => error === failure,
	);
	assert.equal(calls, 1);
});
