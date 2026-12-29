import type { WorkflowStepConfig } from "cloudflare:workers";
import assert from "node:assert/strict";
import { type ChatTurnStepRunner, driveChatTurnSteps } from "./chat-turn-steps";

const admit = async () => true;
const retry = {
	retries: { limit: 5, delay: "15 seconds", backoff: "exponential" },
};

function makeHarness(
	sleep: ChatTurnStepRunner["sleep"] = async () => {
		assert.fail("Unexpected workflow sleep");
	},
) {
	const memo = new Map<string, unknown>();
	const configs = new Map<string, WorkflowStepConfig>();
	const reports: unknown[] = [];
	const step: ChatTurnStepRunner = {
		async do<T>(
			name: string,
			config: WorkflowStepConfig,
			run: (context: { attempt: number }) => Promise<T>,
		) {
			configs.set(name, config);
			if (!memo.has(name)) memo.set(name, await run({ attempt: 1 }));
			return memo.get(name) as T;
		},
		sleep,
		async reportComplete(result) {
			reports.push(result);
		},
	};
	return { step, configs, reports };
}

// Returning is insufficient: the explicit report triggers Agent settlement.
{
	const { step, configs, reports } = makeHarness();
	await driveChatTurnSteps(step, {
		markStarted: async () => {},
		runFacetTurn: async () =>
			JSON.stringify({
				text: "Cycle done",
				stopReason: "end_turn",
				toolCalls: [
					{ name: "search", ok: true },
					{ name: "read", ok: false },
					{ ignored: true },
				],
			}),
	});
	assert.deepEqual(
		[...configs],
		[
			["mark-workflow-started", retry],
			["facet-turn", retry],
		],
	);
	assert.deepEqual(reports, [
		{
			text: "Cycle done",
			stopReason: "end_turn",
			toolCalls: [
				{ name: "search", ok: true },
				{ name: "read", ok: false },
			],
		},
	]);
}

// A cancellation tombstone wins before the facet can run.
{
	const { step, configs, reports } = makeHarness();
	await driveChatTurnSteps(step, {
		markStarted: async () => false,
		runFacetTurn: async () => assert.fail("Canceled turn entered the facet"),
	});
	assert.deepEqual([...configs.keys()], ["mark-workflow-started"]);
	assert.deepEqual(reports, [
		{ text: "", stopReason: "canceled", toolCalls: [] },
	]);
}

// Agent-side failure settlement needs the typed billing code.
{
	const { step, reports } = makeHarness();
	const denial = {
		text: "Billing policy blocked this turn.",
		stopReason: "billing_policy_denied",
		error: "Inference blocked by billing policy: monthly_credit_limit_reached",
		billingCode: "monthly_credit_limit_reached",
	};
	await driveChatTurnSteps(step, {
		markStarted: admit,
		runFacetTurn: async () => JSON.stringify(denial),
	});
	assert.deepEqual(reports, [{ ...denial, toolCalls: [] }]);
}

// A supervised turn resumes a pending command after workflow restart without
// replaying inference or completing before the command is terminal.
{
	const segments: number[] = [];
	const observations: Array<[number, string[]]> = [];
	let commandIsTerminal = false;
	const { step, configs, reports } = makeHarness(async (name, delay) => {
		assert.deepEqual([name, delay], ["computer-wait-0-0", "30 seconds"]);
		if (!commandIsTerminal) throw new Error("Workflow invocation restarted");
	});
	const ops = {
		supervised: true,
		markStarted: admit,
		runFacetTurn: async (segment = 0) => {
			segments.push(segment);
			if (segment === 0) {
				return JSON.stringify({
					stopReason: "computer_pending",
					pendingComputerExecutions: ["exec-original"],
				});
			}
			assert.ok(commandIsTerminal, "Continuation needs terminal evidence");
			return JSON.stringify({
				text: "Command failed: exit 1",
				stopReason: "stop",
			});
		},
		readComputerExecutions: async (segment: number, ids: string[]) => {
			observations.push([segment, ids]);
			return { ready: commandIsTerminal, retryAfterSeconds: 30 };
		},
	};
	await assert.rejects(driveChatTurnSteps(step, ops), /invocation restarted/);
	assert.deepEqual(reports, []);
	commandIsTerminal = true;
	await driveChatTurnSteps(step, ops);
	assert.deepEqual(segments, [0, 1]);
	assert.deepEqual(observations, [
		[0, ["exec-original"]],
		[0, ["exec-original"]],
	]);
	const supervisedRetry = { ...retry, timeout: "30 minutes" };
	assert.deepEqual(
		[...configs],
		[
			["mark-workflow-started", retry],
			["facet-turn", supervisedRetry],
			["computer-status-0-0", retry],
			["computer-status-0-1", retry],
			["facet-turn-continuation-1", supervisedRetry],
		],
	);
	assert.deepEqual(reports, [
		{ text: "Command failed: exit 1", stopReason: "stop", toolCalls: [] },
	]);
}

// A later command gets its own execution set; an expired fence stops the turn.
{
	const { step, reports } = makeHarness();
	const segments: number[] = [];
	const observations: Array<[number, string[]]> = [];
	await assert.rejects(
		driveChatTurnSteps(step, {
			markStarted: admit,
			runFacetTurn: async (segment = 0) => {
				segments.push(segment);
				return JSON.stringify({
					stopReason: "computer_pending",
					pendingComputerExecutions: [`exec-${segment}`],
				});
			},
			readComputerExecutions: async (segment, ids) => {
				observations.push([segment, ids]);
				if (segment === 1) throw new Error("Original Work Attempt expired");
				return { ready: true, retryAfterSeconds: 15 };
			},
		}),
		/Original Work Attempt expired/,
	);
	assert.deepEqual(segments, [0, 1]);
	assert.deepEqual(observations, [
		[0, ["exec-0"]],
		[1, ["exec-1"]],
	]);
	assert.deepEqual(reports, []);
}

// Invalid execution lists must fail closed, before observation or settlement.
for (const pending of [
	undefined,
	[],
	[""],
	["duplicate", "duplicate"],
	"exec-id",
]) {
	const { step, reports } = makeHarness();
	await assert.rejects(
		driveChatTurnSteps(step, {
			markStarted: admit,
			runFacetTurn: async () =>
				JSON.stringify({
					stopReason: "computer_pending",
					pendingComputerExecutions: pending,
				}),
			readComputerExecutions: async () =>
				assert.fail("Observed invalid execution IDs"),
		}),
		/Invalid pending computer execution segment/,
	);
	assert.deepEqual(reports, []);
}

// Deferral waits without settling and then starts a fresh admission checkpoint.
{
	const sleeps: string[] = [];
	let calls = 0;
	const { step, configs, reports } = makeHarness(async (name, delay) => {
		assert.deepEqual(reports, []);
		sleeps.push(`${name}:${delay}`);
	});
	const ops = {
		markStarted: admit,
		runFacetTurn: async () =>
			JSON.stringify(
				++calls < 3
					? { stopReason: "turn_deferred", retryAfterSeconds: 17 }
					: { text: "After pressure", stopReason: "stop" },
			),
	};
	await driveChatTurnSteps(step, ops);
	assert.deepEqual(
		[...configs.keys()],
		[
			"mark-workflow-started",
			"facet-turn",
			"facet-turn-admission-1",
			"facet-turn-admission-2",
		],
	);
	assert.deepEqual(sleeps, [
		"facet-turn-wait:17 seconds",
		"facet-turn-admission-1-wait:17 seconds",
	]);
	assert.deepEqual(reports, [
		{ text: "After pressure", stopReason: "stop", toolCalls: [] },
	]);
}

// Persistent admission pressure must eventually fail instead of waiting forever.
{
	let waits = 0;
	const { step, reports } = makeHarness(async () => {
		assert.ok(++waits <= 60, "Admission wait exceeded its ceiling");
	});
	await assert.rejects(
		driveChatTurnSteps(step, {
			markStarted: admit,
			runFacetTurn: async () =>
				JSON.stringify({ stopReason: "turn_deferred", retryAfterSeconds: 17 }),
		}),
		/not admitted/,
	);
	assert.equal(waits, 60);
	assert.deepEqual(reports, []);
}
