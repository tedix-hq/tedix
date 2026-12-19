import assert from "node:assert/strict";
import { ComputerEnvironmentController } from "./computer-environment";
import type { ComputerEnvironmentActions } from "./computer-environment-types";

const work = {
	workItemId: "fixture-work",
	attemptId: "fixture-attempt",
	tediId: "fixture-tedi",
};
const leaseId = "fixture-lease-1";
const repoPath = "/home/tedi/workstation/repo";
const pendingStatus = { ok: true, ready: false };
const passiveStatus = {
	...pendingStatus,
	workstationLease: { id: leaseId, status: "active", ...work },
	readiness: { toolsReady: true, repoReady: false },
	repoSync: { configured: false, status: "not_configured" },
};
const readyStatus = {
	...passiveStatus,
	ready: true,
	readiness: { toolsReady: true, repoReady: true },
	repoSync: { status: "cloned", workdir: repoPath },
};

function fixture(
	status: ComputerEnvironmentActions["status"],
	captureAuthority = async () => work,
) {
	const values = new Map<string, unknown>();
	const store = {
		get: async <T>(key: string) => values.get(key) as T | undefined,
		put: async (key: string, value: unknown) => {
			values.set(key, value);
		},
		delete: async (key: string) => values.delete(key),
	};
	let opens = 0;
	let elapsed = 0;
	const forbidden = async () => {
		assert.fail("Unexpected Computer effect");
	};
	const actions = {
		open: async () => ({ ok: true, leaseId: `fixture-lease-${++opens}` }),
		status,
		close: forbidden,
		files: forbidden,
		start: forbidden,
		read: forbidden,
		wait: forbidden,
		cancel: forbidden,
	};
	const controller = (runId = "owner", authority = captureAuthority) =>
		new ComputerEnvironmentController(
			store,
			"fixture-scope",
			actions,
			async (ms) => {
				elapsed += ms;
			},
			runId,
			undefined,
			{ budgetMs: 2_000, now: () => elapsed, captureAuthority: authority },
		);
	const owner = controller();
	return {
		controller,
		open: async (callId: string) =>
			(await owner.open("repository", callId)) as Record<string, unknown>,
		assertRetained: async () => {
			assert.equal(opens, 1, "the original acquisition must not reprovision");
			assert.equal((await owner.selected())?.leaseId, leaseId);
		},
		elapsed: () => elapsed,
	};
}

{
	let fiberStatus = "completed";
	const computer = fixture(async () => ({
		...passiveStatus,
		provisioningFiber: { fiberId: "fixture-fiber", status: fiberStatus },
	}));
	assert.partialDeepStrictEqual(await computer.open("first"), {
		ready: false,
		dependency: "repository_not_configured",
	});

	const changedAuthority = async () => ({
		...work,
		attemptId: "other-attempt",
	});
	const successor = computer.controller("successor", changedAuthority);
	for (const contender of [
		successor,
		computer.controller("owner", changedAuthority),
	]) {
		assert.partialDeepStrictEqual(
			await contender.open("repository", "continuation"),
			{ dependency: "computer_attempt_ownership" },
		);
	}
	assert.partialDeepStrictEqual(await successor.exec({ command: "pwd" }), {
		executed: false,
		dependency: "computer_attempt_ownership",
	});

	// Only the original owner can use the refused call ID and continue the lease.
	assert.partialDeepStrictEqual(await computer.open("continuation"), {
		dependency: "repository_not_configured",
	});
	for (const terminal of ["error", "aborted"]) {
		fiberStatus = terminal;
		assert.partialDeepStrictEqual(await computer.open(`ended-${terminal}`), {
			ready: false,
			dependency: "computer_provisioning_ended",
		});
	}
	assert.equal(computer.elapsed(), 0, "settled dependencies must not poll");
	await computer.assertRetained();
}

{
	// Passive not_configured must not stop an acquisition whose fiber is running.
	let firstStatus = true;
	const computer = fixture(async () => {
		if (!firstStatus) return readyStatus;
		firstStatus = false;
		return {
			...passiveStatus,
			provisioningFiber: { fiberId: "fixture-fiber", status: "running" },
		};
	});
	assert.equal((await computer.open("running")).ready, true);
}

{
	let ready = false;
	let authorityError: Error | undefined;
	const computer = fixture(
		async (_environment, _timeout, refreshNative) => {
			if (ready) return readyStatus;
			return refreshNative ? pendingStatus : passiveStatus;
		},
		async () => {
			if (authorityError) throw authorityError;
			return work;
		},
	);
	await computer.open("first");
	const pending = await computer.open("continuation");
	assert.partialDeepStrictEqual(pending, {
		ready: false,
		dependency: "native_readiness_receipt",
	});
	assert.equal(pending.leaseId, undefined);
	assert.equal(pending.cwd, undefined);

	authorityError = Object.assign(new Error("Work authority unavailable"), {
		status: 503,
	});
	const unavailable = await computer.open("retry");
	assert.partialDeepStrictEqual(unavailable, {
		ready: false,
		terminal: true,
		dependency: "work_authority_read",
		retryable: true,
		retainedLeaseId: leaseId,
	});
	assert.equal(unavailable.leaseId, undefined);
	assert.equal(unavailable.cwd, undefined);

	const denied = Object.assign(new Error("Work authority forbidden"), {
		status: 403,
	});
	authorityError = denied;
	await assert.rejects(computer.open("retry"), (error) => error === denied);

	authorityError = undefined;
	ready = true;
	assert.partialDeepStrictEqual(await computer.open("retry"), {
		ready: true,
		cwd: repoPath,
	});
	await computer.assertRetained();
}
