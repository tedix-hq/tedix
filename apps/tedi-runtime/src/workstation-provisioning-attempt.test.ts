import assert from "node:assert/strict";
import type { FiberInspection } from "agents";
import {
	admitWorkstationProvisioning,
	isActiveWorkstationProvisioningFiber,
	observeWorkstationRefresh,
	shouldStartWorkstationProvisioningSuccessor,
	workstationPreparationObservation,
	workstationProvisioningAttemptKey,
	workstationProvisioningFiberName,
} from "./workstation-provisioning-attempt";

function fiber(
	fiberId: string,
	status: FiberInspection["status"],
	overrides: Partial<FiberInspection> = {},
): FiberInspection {
	return {
		createdAt: 1,
		fiberId,
		name: workstationProvisioningFiberName("lease-1"),
		status,
		...overrides,
	};
}

const interrupted = fiber("interrupted", "interrupted");
const settled = { ...interrupted, settledAt: 2 };
const failed = fiber("failed", "error", { settledAt: 2 });
assert.equal(
	workstationProvisioningAttemptKey("lease-1", null),
	"workstation-provision:lease-1",
	"the first attempt must remain discoverable by its stored key",
);
assert.equal(
	workstationProvisioningAttemptKey("lease-1", failed),
	"workstation-provision:lease-1:after:failed",
	"callers retrying the same terminal attempt must share a distinct stored key",
);
assert.equal(isActiveWorkstationProvisioningFiber(settled), false);
assert.equal(
	shouldStartWorkstationProvisioningSuccessor(
		interrupted,
		"provisioning",
		false,
	),
	false,
	"an unsettled interruption is still owned by recovery",
);
assert.equal(
	shouldStartWorkstationProvisioningSuccessor(settled, "provisioning", false),
	true,
	"a settled interruption can be retried",
);
for (const [attempt, retry] of [
	[2, true],
	[3, false],
] as const) {
	assert.equal(
		shouldStartWorkstationProvisioningSuccessor(
			{ ...failed, metadata: { provisioningAttempt: attempt } },
			"provisioning",
			false,
		),
		retry,
		`retry decision after provisioning attempt ${attempt}`,
	);
}
for (const [reason, nextAction, error, retry] of [
	["retained clone", "wait_for_repo_sync", null, true],
	["credential setup", "configure_github_credentials", null, false],
	[
		"Computer reconnect timeout",
		null,
		"CloudflareContainerBackend(container) [stage=ws]: /ws upgrade did not arrive within 180000ms",
		true,
	],
	[
		"disposed Computer RPC stream",
		null,
		"WritableStream RPC stub was disposed without calling close()",
		true,
	],
	[
		"configuration failure without a next action",
		null,
		"GitHub credentials are required before the repo can be prepared",
		false,
	],
] as const) {
	assert.equal(
		shouldStartWorkstationProvisioningSuccessor(
			settled,
			"blocked",
			false,
			nextAction,
			error,
		),
		retry,
		reason,
	);
}
assert.equal(
	shouldStartWorkstationProvisioningSuccessor(failed, "provisioning", true),
	false,
	"readiness must suppress retries even if the status still says provisioning",
);

const refreshInput = { leaseId: "lease-1", refreshId: "generation:refresh-1" };
const refreshKey = "workstation-provision:lease-1:refresh:generation:refresh-1";
let exact: FiberInspection | null = null;
let starts = 0;
let prior = interrupted;
const refreshDeps = {
	inspect: async (key: string) => {
		return key === refreshKey ? exact : null;
	},
	latest: async () => prior,
	start: async (key: string) => {
		assert.equal(key, refreshKey);
		starts++;
		exact = fiber("refresh", "running");
		return exact;
	},
};
const observeRefresh = () =>
	observeWorkstationRefresh(refreshInput, refreshDeps);
assert.equal((await observeRefresh()).ready, false);
assert.equal(starts, 0, "recovery must settle before native refresh starts");

const readyReceipt = { ok: true, ready: true };
const readySnapshot = { ...refreshInput, refreshReceipt: readyReceipt };
prior = fiber("old-ready", "completed", { snapshot: readySnapshot });
assert.equal(
	(await observeRefresh()).ready,
	false,
	"old readiness cannot satisfy a refresh",
);
assert.equal(starts, 1, "start a fresh fiber after prior provisioning settles");
await observeRefresh();
assert.equal(starts, 1, "reopening observes the same durable refresh");

const refresh = fiber("refresh", "completed", { snapshot: readySnapshot });
exact = refresh;
assert.equal((await observeRefresh()).ready, true);

const mismatches = [{ leaseId: "another-lease" }, { refreshId: "old-refresh" }];
for (const mismatch of mismatches) {
	exact = { ...refresh, snapshot: { ...readySnapshot, ...mismatch } };
	const result = await observeRefresh();
	assert.equal(result.ready, false, "a foreign receipt cannot prove readiness");
	assert.equal(
		result.ok,
		false,
		"a foreign terminal receipt cannot count as success",
	);
}
exact = {
	...refresh,
	snapshot: {
		...refreshInput,
		refreshReceipt: { ready: false, repoSync: { status: "failed" } },
	},
};
assert.equal(
	(await observeRefresh()).ok,
	false,
	"a matching refresh that settled without readiness is a failure",
);

const owner = {};
let admitted: FiberInspection | null = null;
const requests = ["refresh-a", "refresh-b", "ordinary-successor"].map((id) =>
	admitWorkstationProvisioning(owner, "shared-lease", {
		active: async () => admitted,
		start: async () => {
			await Promise.resolve();
			assert.equal(
				admitted,
				null,
				"concurrent admission must start only one fiber",
			);
			admitted = fiber(id, "running");
			return { ...admitted, accepted: true };
		},
	}),
);
const admissions = await Promise.all(requests);
assert.equal(admissions.filter((r) => r.accepted).length, 1);
assert.equal(new Set(admissions.map((r) => r.fiberId)).size, 1);

// Pending observations carry only matched diagnostics, never a ready/ownership
// claim, and never launch another fiber merely to obtain richer evidence.
{
	const receipt = {
		ready: true,
		observedAt: "2026-09-21T20:23:40.000Z",
		repoSync: {
			status: "syncing",
			executionId: "repo-clone-retained",
			executionState: "admitting",
			error: "PRIVATE",
			stdout: "PRIVATE",
		},
		bootstrap: {
			nextAction: "wait_for_repo_sync",
			lastBootstrapError: "PRIVATE",
		},
	};
	const snapshot = { ...refreshInput, refreshReceipt: receipt };
	const pending = fiber("pending-refresh", "running", { snapshot });
	exact = pending;
	const pendingFiber = { fiberId: "pending-refresh", status: "running" };
	assert.deepEqual(await observeRefresh(), {
		ok: true,
		ready: false,
		provisioningFiber: pendingFiber,
		lastObservation: {
			...refreshInput,
			source: "native_refresh",
			observedAt: receipt.observedAt,
			repoSync: {
				status: "syncing",
				executionId: "repo-clone-retained",
				executionState: "admitting",
			},
			bootstrap: { nextAction: "wait_for_repo_sync" },
			provisioningFiber: pendingFiber,
		},
	});
	for (const mismatch of mismatches) {
		exact = { ...pending, snapshot: { ...snapshot, ...mismatch } };
		assert.equal((await observeRefresh()).lastObservation, undefined);
	}
	assert.equal(
		starts,
		1,
		"observing pending diagnostics must not start a new fiber",
	);
}

// Short malformed values are rejected too: diagnostics cannot carry arbitrary
// errors, control characters, or impossible timestamps disguised as identifiers.
for (const observedAt of [
	"not-a-date",
	"2026-02-30T00:00:00.000Z",
	"2026-09-21T00:00:00.000Z\n",
]) {
	const result = workstationPreparationObservation({
		leaseId: "lease\nsecret",
		refreshId: "refresh token",
		source: "native_refresh",
		receipt: {
			observedAt,
			repoSync: {
				status: "custom secret",
				executionId: "id\u0000secret",
				executionState: "unexpected",
			},
			bootstrap: { nextAction: "run arbitrary text" },
		},
		fiber: { fiberId: "fiber\rsecret", status: "stalled secret" },
	});
	assert.deepEqual(result, {
		source: "native_refresh",
		repoSync: {},
		bootstrap: {},
		provisioningFiber: {},
	});
}

const oversized = workstationPreparationObservation({
	leaseId: refreshInput.leaseId,
	source: "persisted_status",
	receipt: { repoSync: { executionId: "x".repeat(257) } },
});
assert.equal(oversized.repoSync.executionId, undefined);
