import assert from "node:assert/strict";
import type { PlatformClient } from "./brain/platform-client";
import {
	acquisitionWorkAuthority,
	beginComputerAcquisition,
	confirmComputerAcquisition,
	originalAcquisitionAuthority,
	reconcileComputerAcquisition,
	replaceComputerAcquisition,
	withAcquisitionLock,
	type AcquisitionStore,
	type ComputerAcquisition,
} from "./computer-acquisition";
import type { ComputerEnvironment } from "./computer-environment-types";
import { delegatedWorkLeaseKey } from "./delegated-work-lease-keys";

function fixture(
	preparation: ComputerEnvironment["preparation"] = "repository",
) {
	const rows = new Map<string, unknown>();
	const store: AcquisitionStore = {
		get: async <T>(key: string) =>
			structuredClone(rows.get(key)) as T | undefined,
		put: async (key, value) => {
			rows.set(key, structuredClone(value));
		},
	};
	const intent = {
		callId: "fixture-run:fixture-call",
		scopeKey: "computer-environment:fixture-workspace",
		ownerRunId: "fixture-run",
		generation: "computer-fixture-generation",
		preparation,
		work: {
			workItemId: "fixture-work",
			attemptId: "fixture-attempt",
			tediId: "fixture-tedi",
		},
	} satisfies ComputerAcquisition;
	const environment: ComputerEnvironment = {
		leaseId: "fixture-lease",
		workstationId: "fixture-workstation",
		preparation,
		cwd: "/fixture/workspace",
		ready: false,
	};
	const reconcile = (
		assertAuthority: (
			receipt: ComputerAcquisition,
		) => Promise<void> = async () => {},
	) =>
		reconcileComputerAcquisition(
			store,
			intent.ownerRunId,
			intent.callId,
			assertAuthority,
		);
	return { rows, store, intent, environment, reconcile };
}
async function confirmedFixture(
	preparation?: ComputerEnvironment["preparation"],
) {
	const f = fixture(preparation);
	await beginComputerAcquisition(f.store, f.intent);
	await confirmComputerAcquisition(f.store, f.intent, f.environment);
	await f.store.put(f.intent.scopeKey, f.environment);
	await f.store.put(`${f.intent.scopeKey}:owner`, f.intent.ownerRunId);
	await f.store.put(`${f.intent.scopeKey}:generation`, f.intent.generation);
	return f;
}

// Concurrent delivery may claim provisioning once and confirm only one lease.
{
	const { store, intent, environment, reconcile } = fixture();
	const unexpectedAuthority = async () =>
		assert.fail("recovery must not check authority without confirmation");
	assert.equal(await reconcile(unexpectedAuthority), null);
	await assert.rejects(
		confirmComputerAcquisition(store, intent, environment),
		/confirmation/,
	);
	await Promise.all([
		beginComputerAcquisition(store, intent),
		assert.rejects(beginComputerAcquisition(store, intent), /unknown/),
	]);
	assert.equal(await reconcile(unexpectedAuthority), null);
	await assert.rejects(
		confirmComputerAcquisition(store, intent, {
			...environment,
			preparation: "shell",
		}),
		/confirmation/,
	);
	await Promise.all([
		confirmComputerAcquisition(store, intent, environment),
		assert.rejects(
			confirmComputerAcquisition(store, intent, {
				...environment,
				leaseId: "other-lease",
			}),
			/confirmation/,
		),
	]);
	assert.equal(
		(await beginComputerAcquisition(store, intent)).confirmed?.leaseId,
		environment.leaseId,
	);
}
// The same call ID cannot be reused after the Work binding or selection changes.
{
	const { store, intent, environment } = fixture();
	await beginComputerAcquisition(store, intent);
	for (const change of [
		{ scopeKey: "other-scope" },
		{ ownerRunId: "other-run" },
		{ preparation: "shell" as const },
		{ work: null },
		{ work: { ...intent.work, attemptId: "successor-attempt" } },
	])
		await assert.rejects(
			beginComputerAcquisition(store, { ...intent, ...change }),
			/identity/,
		);
	await assert.rejects(
		confirmComputerAcquisition(store, { ...intent, work: null }, environment),
		/confirmation/,
	);
}
{
	const { rows, store, intent, environment, reconcile } =
		await confirmedFixture();
	const selected = { ...environment, ready: true, cwd: "/fixture/current-cwd" };
	await store.put(intent.scopeKey, selected);
	const before = structuredClone(rows);
	const receipt = await reconcile();
	assert.ok(receipt?.terminal);
	assert.equal(receipt.kind, "computer_acquisition");
	assert.equal(receipt.leaseId, environment.leaseId);
	assert.equal(receipt.ready, false);
	assert.equal(receipt.cwd, undefined);
	assert.match(receipt.instruction ?? "", /omit cwd/);
	await assert.rejects(
		reconcileComputerAcquisition(
			store,
			"other-run",
			intent.callId,
			async () => {},
		),
		/owner/,
	);
	await assert.rejects(
		reconcile(async (acquisition) => {
			assert.deepEqual(acquisition.work, intent.work);
			throw new Error("Attempt expired");
		}),
		/Attempt expired/,
	);
	assert.deepEqual(
		rows,
		before,
		"reconciliation must leave the selection intact",
	);
}
{
	const { rows, store, intent, environment, reconcile } =
		await confirmedFixture();
	for (const [key, staleValue] of [
		[`${intent.scopeKey}:owner`, "successor-run"],
		[`${intent.scopeKey}:generation`, "successor-generation"],
		[intent.scopeKey, { ...environment, leaseId: "successor-lease" }],
		[intent.scopeKey, { ...environment, preparation: "shell" }],
		[intent.scopeKey, undefined],
	] as const) {
		const original = rows.get(key);
		if (staleValue === undefined) rows.delete(key);
		else await store.put(key, staleValue);
		const before = structuredClone(rows);
		await assert.rejects(reconcile(), /scope, generation or lease changed/);
		assert.deepEqual(
			rows,
			before,
			"failed recovery must not change the selection",
		);
		await store.put(key, original);
	}
}

// The current authority must still be the original admitted tedi Attempt. A new
// Attempt, even for the same Work and run, is not permission to recover this one.
type AttemptPage = Awaited<ReturnType<PlatformClient["listWorkAttempts"]>>;
const liveAttempt = {
	id: "fixture-attempt",
	runId: "fixture-run",
	executorType: "tedi",
	executorId: "fixture-tedi",
	runtimeState: "running",
	finishedAt: null,
	expiresAt: new Date(Date.now() + 60_000).toISOString(),
};
const authorityInput = {
	workItemId: "fixture-work",
	runId: "fixture-run",
	tediId: "fixture-tedi",
	attemptId: "fixture-attempt",
};
function platform(rows: unknown[]) {
	return {
		listWorkAttempts: async () => ({ data: rows }) as AttemptPage,
	};
}
for (const patch of [
	{ expiresAt: new Date(0).toISOString() },
	{ expiresAt: null },
	{ expiresAt: "invalid-date" },
	{ finishedAt: new Date().toISOString() },
	{ runtimeState: "failed" },
	{ executorType: "external_agent" },
	{ executorId: "other-tedi" },
	{ runId: "other-run" },
])
	await assert.rejects(
		acquisitionWorkAuthority(
			platform([{ ...liveAttempt, ...patch }]),
			authorityInput,
		),
		/not active/,
	);

// Capturing authority comes from the retained delegation binding, never whichever
// successor happens to be the newest Work Attempt returned by the platform.
{
	const { store } = fixture();
	const successor = { ...liveAttempt, id: "successor-attempt" };
	let reads = 0;
	const client = async () => {
		reads++;
		return platform([successor, liveAttempt]);
	};
	assert.equal(await originalAcquisitionAuthority(store, client, {}), null);
	assert.equal(reads, 0);
	await assert.rejects(
		originalAcquisitionAuthority(store, client, authorityInput),
		/binding/,
	);
	const bindingKey = delegatedWorkLeaseKey(authorityInput.runId);
	await store.put(bindingKey, {
		workItemId: authorityInput.workItemId,
		attemptId: authorityInput.attemptId,
	});
	assert.deepEqual(
		await originalAcquisitionAuthority(store, client, {
			...authorityInput,
			attemptId: undefined,
		}),
		{
			workItemId: authorityInput.workItemId,
			attemptId: authorityInput.attemptId,
			tediId: authorityInput.tediId,
		},
	);
	for (const input of [
		{ runId: authorityInput.runId },
		{ ...authorityInput, workItemId: "different-work" },
		{ ...authorityInput, attemptId: "successor-attempt" },
		{ ...authorityInput, tediId: undefined },
		{ ...authorityInput, runId: undefined },
	])
		await assert.rejects(
			originalAcquisitionAuthority(store, client, input),
			/authority|binding/,
		);
	await assert.rejects(
		originalAcquisitionAuthority(store, async () => null, authorityInput),
		/unavailable/,
	);
	await assert.rejects(
		originalAcquisitionAuthority(
			store,
			async () =>
				platform([successor, { ...liveAttempt, runtimeState: "failed" }]),
			{ ...authorityInput, attemptId: undefined },
		),
		/not active/,
	);
	await store.put(bindingKey, {
		workItemId: authorityInput.workItemId,
		attemptId: "   ",
	});
	await assert.rejects(
		originalAcquisitionAuthority(store, client, {
			...authorityInput,
			attemptId: undefined,
		}),
		/binding/,
		"incomplete retained binding cannot adopt an available live Attempt",
	);
	assert.equal(reads, 1, "invalid bindings fail before platform lookup");
}

{
	const { store } = fixture();
	const blocked = Promise.withResolvers<void>();
	const order: string[] = [];
	const first = withAcquisitionLock(store, "scope", async () => {
		order.push("first");
		await blocked.promise;
		throw new Error("first failed");
	});
	const firstRejected = assert.rejects(first, /first failed/);
	const second = withAcquisitionLock(store, "scope", async () => {
		order.push("second");
	});
	await withAcquisitionLock(store, "other-scope", async () => {
		order.push("independent");
	});
	assert.deepEqual(order, ["first", "independent"]);
	blocked.resolve();
	await firstRejected;
	await second;
	assert.deepEqual(
		order,
		["first", "independent", "second"],
		"failed holder releases only its own scope lock",
	);
}

// Revoking the old confirmation precedes any replacement effect. Recovery may
// never use a pre-authority snapshot after that proof changes.
{
	const { store, intent, environment, reconcile } = await confirmedFixture();
	const replacement = await replaceComputerAcquisition(
		store,
		intent,
		"replacement-generation",
	);
	assert.equal(await reconcile(), null);
	await assert.rejects(beginComputerAcquisition(store, replacement), /unknown/);
	await assert.rejects(
		replaceComputerAcquisition(store, replacement, "another-generation"),
		/exact confirmed/,
	);
	await confirmComputerAcquisition(store, replacement, {
		...environment,
		leaseId: "replacement-lease",
	});
	await assert.rejects(
		confirmComputerAcquisition(store, intent, environment),
		/confirmation/,
	);
}
{
	const { store, intent, reconcile } = await confirmedFixture();
	await assert.rejects(
		reconcile(async () => {
			await replaceComputerAcquisition(store, intent, "replacement-generation");
		}),
		/confirmation changed/,
	);
}

// A shell-only acquisition still exposes its real OS working directory.
{
	const { environment, reconcile } = await confirmedFixture("shell");
	const receipt = await reconcile();
	assert.equal(receipt?.cwd, environment.cwd);
	assert.equal(receipt?.instruction, undefined);
}
