import assert from "node:assert/strict";
import type { PiStepReceipt } from "./pi-provider-accounting";
import type { ReconciledEffect } from "./pi-effect-reconciliation";
import {
	PiTurnAccounting,
	type PiAccountingAuthority,
} from "./pi-turn-accounting";
import { REPOSITORY_STARTING_INSTRUCTION } from "./computer-acquisition";

async function test(name: string, run: () => Promise<void>) {
	await run();
}

function fixture(beforeReserve?: PiAccountingAuthority["reserveStep"]) {
	const rows = new Map<string, unknown>();
	const receipts: PiStepReceipt[] = [];
	const reservations = new Map<string, number>();
	const effects = new Map<string, ReconciledEffect>();
	let failReceipt = false;
	let canceled = false;
	const storage = {
		get: async (key: string) => structuredClone(rows.get(key)),
		put: async (key: string, value: unknown) => {
			rows.set(key, structuredClone(value));
		},
	} as unknown as Pick<DurableObjectStorage, "get" | "put">;
	const authority: PiAccountingAuthority = {
		assertActive: async () => {
			if (canceled) throw new Error("run canceled");
		},
		reserveStep: async (reservation) => {
			await beforeReserve?.(reservation);
			reservations.set(reservation.stepId, reservation.estimatedTokens);
		},
		recordStep: async (receipt) => {
			receipts.push(receipt);
			if (failReceipt) throw new Error("lost acknowledgement");
		},
		reconcileEffect: async (_run, callId) => effects.get(callId) ?? null,
	};
	return {
		rows,
		receipts,
		reservations,
		effects,
		cancel() {
			canceled = true;
		},
		loseAcknowledgement(value: boolean) {
			failReceipt = value;
		},
		create() {
			return new PiTurnAccounting(storage, authority);
		},
	};
}
const usage = { inputTokens: 60, outputTokens: 40, totalTokens: 100 };
const context = { messages: [{ role: "user" as const, content: "hello" }] };

await test("token totals and the step ceiling survive an accounting reset", async () => {
	const f = fixture();
	const first = f.create();
	const policy = { maxSteps: 2 };
	const { providerAttempt } = await first.prepareProviderAttempt(
		"a",
		context,
		policy,
	);
	await first.recordProviderUsage(usage, [], providerAttempt);

	const resumed = f.create();
	const next = await resumed.prepareProviderAttempt("a", context, policy);
	await resumed.recordProviderUsage(
		{ inputTokens: 20, outputTokens: 10, totalTokens: 30 },
		[],
		next.providerAttempt,
	);
	assert.deepEqual(await resumed.usage(), {
		inputTokens: 80,
		outputTokens: 50,
		totalTokens: 130,
	});
	await assert.rejects(
		resumed.prepareProviderAttempt("a", context, policy),
		/ceiling/,
	);
	await resumed.begin("other");
	assert.equal((await resumed.usage()).totalTokens, null);
});

await test("a lost acknowledgement remains a durable fault without a legacy recovery hook", async () => {
	const f = fixture();
	const a = f.create();
	const { providerAttempt } = await a.prepareProviderAttempt(
		"receipt",
		context,
		{},
	);
	f.loseAcknowledgement(true);
	await assert.rejects(
		a.recordProviderUsage(usage, [], providerAttempt),
		/lost acknowledgement/,
	);
	await assert.rejects(a.assertComplete(), /acknowledgement/);
	f.loseAcknowledgement(false);
	await assert.rejects(f.create().begin("receipt"), /acknowledgement/);
	assert.equal(f.receipts.length, 1);
});

await test("interrupted inference retains its reservation and unknown usage separately", async () => {
	const f = fixture();
	const first = f.create();
	const { providerAttempt: interrupted } = await first.prepareProviderAttempt(
		"reset",
		context,
		{},
	);
	await first.beforeToolCall("read-skill", "read_skill");
	const resumed = f.create();
	const { providerAttempt: next } = await resumed.prepareProviderAttempt(
		"reset",
		context,
		{},
	);
	await resumed.recordProviderUsage(usage, [], next);
	await resumed.assertComplete();
	assert.deepEqual(f.receipts, [
		{ runId: "reset", stepId: interrupted.attemptId, actualTokens: null },
		{ runId: "reset", stepId: next.attemptId, actualTokens: 100 },
	]);
	assert.equal((await resumed.usage()).totalTokens, null);
	assert.equal(f.reservations.size, 2);
});

await test("safe discovery cannot clear a concurrently dispatched mutation fence", async () => {
	const f = fixture();
	const a = f.create();
	await a.prepareProviderAttempt("mixed", context, {});
	await Promise.all([
		a.beforeToolCall("lookup", "read_skill"),
		a.beforeToolCall("approval", "decide_work_approval"),
		a.beforeToolCall("write", "write"),
	]);
	assert.deepEqual((await a.inspect("mixed")).attempts[0]?.effectIds?.sort(), [
		"approval",
		"write",
	]);
	await assert.rejects(
		f.create().prepareProviderAttempt("mixed", context, {}),
		/interrupted/i,
	);
});

await test("cancellation still accounts for billed inference and prevents more dispatch", async () => {
	const f = fixture();
	const a = f.create();
	const { providerAttempt } = await a.prepareProviderAttempt(
		"cancel",
		context,
		{},
	);
	f.cancel();
	await assert.rejects(a.beforeToolCall("tool", "write"), /run canceled/);
	await assert.rejects(
		a.recordProviderUsage(usage, [], providerAttempt),
		/run canceled/,
	);
	await assert.rejects(a.assertComplete(), /run canceled/);
	await assert.rejects(
		a.prepareProviderAttempt("cancel", context, {}),
		/run canceled/,
	);
	assert.deepEqual(f.receipts, [
		{ runId: "cancel", stepId: providerAttempt.attemptId, actualTokens: 100 },
	]);
	assert.equal(f.reservations.size, 1);
});

await test("cumulative billed input does not impose a per-call context-window ceiling", async () => {
	const a = fixture().create();
	for (let index = 0; index < 30; index++) {
		const { providerAttempt } = await a.prepareProviderAttempt(
			"long",
			context,
			{ maxSteps: 40 },
		);
		await a.recordProviderUsage(
			{ ...usage, inputTokens: 71_000, totalTokens: 71_040 },
			[],
			providerAttempt,
		);
	}
	await a.assertComplete();
});

await test("exact running execution receipts seal dispatch without inventing provider usage", async () => {
	const f = fixture();
	const a = f.create();
	const running = {
		executionId: "process",
		terminal: false,
		running: true,
		exitCode: null,
	};
	await a.prepareProviderAttempt("running", context, {});
	await a.beforeToolCall("exec", "exec");
	f.effects.set("exec", running);
	const b = f.create();
	assert.deepEqual(await b.reconcileEffects("running"), [
		{ ...running, toolCallId: "exec" },
	]);
	await b.prepareProviderAttempt("running", context, {});
	assert.equal((await b.usage()).totalTokens, null);
});

await test("acquisition cannot seal an unrelated effect; exact reconciled receipts survive reset", async () => {
	const f = fixture();
	const a = f.create();
	const acquired = {
		kind: "computer_acquisition" as const,
		terminal: true as const,
		leaseId: "lease",
		preparation: "repository" as const,
		ready: false as const,
		instruction: REPOSITORY_STARTING_INSTRUCTION,
	};
	await a.prepareProviderAttempt("acquisition", context, {});
	await a.beforeToolCall("open", "open_computer");
	await a.beforeToolCall("write", "write");
	f.effects.set("open", acquired);
	assert.deepEqual(await f.create().reconcileEffects("acquisition"), []);
	const returned = {
		kind: "facet_tool_returned" as const,
		terminal: true as const,
		tool: "write",
		finishReason: "completed",
		resultLost: true as const,
	};
	f.effects.set("write", returned);
	const expected = [
		{ ...acquired, toolCallId: "open" },
		{ ...returned, toolCallId: "write" },
	];
	assert.deepEqual(await f.create().reconcileEffects("acquisition"), expected);
	f.effects.clear();
	assert.deepEqual(await f.create().reconcileEffects("acquisition"), expected);
});

await test("late provider receipts stay with the original run after rebind", async () => {
	const f = fixture();
	const a = f.create();
	const { providerAttempt: original } = await a.prepareProviderAttempt(
		"original",
		context,
		{},
	);
	const { providerAttempt: newer } = await a.prepareProviderAttempt(
		"newer",
		context,
		{},
	);
	await a.recordProviderUsage(usage, [], original);
	await assert.rejects(
		a.recordProviderUsage(usage, [], {
			runId: "original",
			attemptId: "nonexistent",
		}),
		/no started reserved/,
	);
	await a.recordProviderUsage(usage, [], newer);
	await a.assertComplete();
	assert.deepEqual(f.receipts, [
		{ runId: "original", stepId: original.attemptId, actualTokens: 100 },
		{ runId: "newer", stepId: newer.attemptId, actualTokens: 100 },
	]);
});

await test("a stored receipt conflict from an earlier build does not block dispatch", async () => {
	const f = fixture();
	f.rows.set("pi-accounting:reserved", {
		version: 1,
		runId: "reserved",
		attempts: [],
		fault: "Conflicting inference receipt",
	});
	await f.create().prepareProviderAttempt("reserved", context, {});
});

await test("receipt replays keep first usage but reject a different set of tool calls", async () => {
	const f = fixture();
	const a = f.create();
	const { providerAttempt } = await a.prepareProviderAttempt(
		"overlap",
		context,
		{},
	);
	await Promise.all([
		a.recordProviderUsage(usage, ["b", "a"], providerAttempt),
		a.recordProviderUsage(
			{ ...usage, totalTokens: 200 },
			["a", "b", "a"],
			providerAttempt,
		),
	]);
	await assert.rejects(
		a.recordProviderUsage(usage, ["c"], providerAttempt),
		/Conflicting/,
	);
	await a.assertComplete();
	assert.deepEqual(await a.usage(), usage);
	assert.deepEqual(f.receipts, [
		{ runId: "overlap", stepId: providerAttempt.attemptId, actualTokens: 100 },
	]);
});

await test("overlapping provider preparations own distinct reservations", async () => {
	const held = Promise.withResolvers<void>();
	const reserving = Promise.withResolvers<void>();
	let firstReservation = true;
	const f = fixture(async () => {
		if (!firstReservation) return;
		firstReservation = false;
		reserving.resolve();
		await held.promise;
	});
	const accounting = f.create();
	const first = accounting.prepareProviderAttempt(
		"overlapping-dispatch",
		context,
		{},
	);
	await reserving.promise;
	const next = accounting.prepareProviderAttempt(
		"overlapping-dispatch",
		context,
		{},
	);
	held.resolve();
	const { providerAttempt: original } = await first;
	const { providerAttempt: second } = await next;
	await accounting.recordProviderUsage(usage, ["first-effect"], original);
	await accounting.recordProviderUsage(
		{ inputTokens: 120, outputTokens: 80, totalTokens: 200 },
		["second-effect"],
		second,
	);
	await accounting.beforeToolCall("first-effect", "write");
	await accounting.beforeToolCall("second-effect", "execute");
	const checkpoint = await accounting.inspect(original.runId);
	assert.deepEqual(
		checkpoint.attempts.find((attempt) => attempt.id === original.attemptId)
			?.effectIds,
		["first-effect"],
	);
	assert.deepEqual(
		checkpoint.attempts.find((attempt) => attempt.id === second.attemptId)
			?.effectIds,
		["second-effect"],
	);
	await accounting.assertComplete();
	assert.equal(f.reservations.size, 2);
	assert.deepEqual(
		f.receipts.filter(({ actualTokens }) => actualTokens !== null),
		[
			{ runId: original.runId, stepId: original.attemptId, actualTokens: 100 },
			{ runId: second.runId, stepId: second.attemptId, actualTokens: 200 },
		],
	);
});

await test("old accounting requires explicit transfer and cannot dispatch anew", async () => {
	const f = fixture();
	await f.create().prepareProviderAttempt("migration-source", context, {});
	const checkpoint = f.rows.get("pi-accounting:migration-source")!;
	f.rows.delete("pi-accounting:migration-source");
	f.rows.set("think-accounting:migration-source", checkpoint);
	await assert.rejects(
		f.create().prepareProviderAttempt("migration-source", context, {}),
		/explicit state cutover/,
	);
	assert.equal(f.reservations.size, 1);
});
