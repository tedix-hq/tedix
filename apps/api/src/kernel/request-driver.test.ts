import type { LaneExecutionPolicy } from "@tedix/api-contract/schemas/lane-execution";
import type { KernelExecutorRouter } from "./request-executor-routing";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import { createDbQueryClient } from "@tedix/db/query-client";
import {
	kernelRequests,
	kernelRequestEvents,
} from "@tedix/db/schema/kernel-requests";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import {
	getKernelRequest,
	receiveKernelRequest,
} from "@tedix/db/queries/kernel-requests/requests";
import {
	receivedKernelRequest,
	type KernelAcceptanceReader,
	type KernelRequestEvent,
} from "./request-coordinator";
import {
	applyKernelRequestEvent,
	driveKernelRequest,
	type KernelRequestSourceReader,
} from "./request-driver";
const now = () => "2026-10-17T10:00:00.000Z";
const policy = {
	nextOwner: "kernel-example",
	retryMs: 1000,
	probeTimeoutMs: 100,
	maxProbeAttempts: 3,
	runBudgetMs: 1000,
};
const scope = {
	organizationId: "org-example",
	ownerUserId: "user-ada",
	id: "request-one",
};
async function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(schemaDdl(kernelRequests));
	sqlite.exec(schemaDdl(kernelRequestEvents));
	const db = createDbQueryClient(
		createD1Facade(sqlite, { maxBoundParams: 100 }),
	);
	let row = (await receiveKernelRequest(db, {
		...scope,
		sourceKind: "home",
		sourceId: "run-one",
		conversationId: "home-one",
		snapshot: receivedKernelRequest(),
		nextOwner: policy.nextOwner,
		nextAction: "file",
		nextDueAt: now(),
		lastEventId: "received",
		createdAt: now(),
		updatedAt: now(),
	}))!;
	const events: KernelRequestEvent[] = [
		{ kind: "file", workItemId: "work-one" },
		{
			kind: "brief",
			revision: 1,
			checks: [
				{
					kind: "os_output_revision",
					outputId: "output-one",
					revisionId: "revision-one",
				},
			],
		},
		{ kind: "start", attemptId: "attempt-one" },
	];
	for (const event of events) {
		row = await applyKernelRequestEvent(db, row, event, policy, now());
	}
	const reader: KernelAcceptanceReader = {
		readOutputRevision: vi.fn(async () => ({
			revisionId: "revision-one",
			evidenceRef: "output:one",
		})),
		readRepositoryDelivery: async () => {
			throw new Error("not configured");
		},
	};
	const source: KernelRequestSourceReader = {
		readExecution: async () => ({
			attemptId: "attempt-one",
			outcome: "succeeded",
		}),
		deliverReport: vi.fn(async () => ({
			status: "acknowledged" as const,
			receiptRef: "home:report-one",
		})),
	};
	const drive = () =>
		driveKernelRequest(db, scope, policy, source, reader, now);
	const reload = () => getKernelRequest(db, scope);
	return { drive, reload, reader, source };
}
describe("durable request driver", () => {
	it("replays pending delivery with the same intent and closes after acknowledgment", async () => {
		const { drive, reload, source, reader } = await fixture();
		const deliver = vi.mocked(source.deliverReport);
		deliver.mockRejectedValueOnce(new Error("eviction after delivery"));
		await expect(drive()).rejects.toThrow("eviction after delivery");
		const pending = (await reload())?.snapshot.delivery;
		expect(pending).toMatchObject({
			status: "pending",
			intentId: expect.any(String),
		});
		const row = await drive();
		expect(row?.snapshot).toMatchObject({
			state: "learned",
			outcome: "verified",
			learning: "no_new_lesson",
			delivery: { status: "acknowledged" },
		});
		expect(row?.nextDueAt).toBeNull();
		await drive();
		expect(deliver.mock.calls.map(([, intentId]) => intentId)).toEqual([
			pending!.intentId,
			pending!.intentId,
		]);
		expect(reader.readOutputRevision).toHaveBeenCalledTimes(1);
	});
	it("keeps failed or unknown checks owned and due without success reports", async () => {
		for (const wrong of [false, true]) {
			const { drive, source, reader } = await fixture();
			reader.readOutputRevision = async () => {
				if (!wrong) throw new Error("unavailable");
				return { revisionId: "wrong", evidenceRef: "output:wrong" };
			};
			const row = await drive();
			expect(row?.snapshot.state).toBe("verifying");
			expect(row?.snapshot.outcome).toBe(wrong ? "failed" : "unknown");
			expect(row?.nextDueAt).not.toBeNull();
			expect(row?.nextOwner).toBe(policy.nextOwner);
			expect(source.deliverReport).not.toHaveBeenCalled();
		}
	});
	it("ignores terminal observations from another Attempt", async () => {
		const { drive, source, reader } = await fixture();
		source.readExecution = async () => ({
			attemptId: "attempt-other",
			outcome: "succeeded",
		});
		expect((await drive())?.snapshot.state).toBe("running");
		expect(reader.readOutputRevision).not.toHaveBeenCalled();
	});
});

async function routingFixture() {
	const f = await fixture();
	const lanePolicy: LaneExecutionPolicy = {
		version: 1,
		role: "maker",
		sharedResourceKeys: ["lanes"],
		makerResourceKey: "makers",
		reservedSlots: 2,
		budgetEnvelopeIds: ["execution-budget"],
		maxAttempts: 3,
		maxDelegationDepth: 2,
		delegationDepth: 0,
		executors: [
			{
				id: "strong",
				kind: "codex",
				principalType: "external_agent",
				principalId: "codex-one",
				resourceKey: "codex",
				costMicros: 100,
				capabilities: ["read"],
			},
			{
				id: "cheap",
				kind: "skill",
				principalType: "tedi",
				principalId: "skill-one",
				resourceKey: "skill",
				costMicros: 10,
				capabilities: ["read"],
			},
		],
	};
	const state = {
		reconciled: false,
		authorized: true,
		attempts: 1,
	};
	const router: KernelExecutorRouter = {
		readContext: async () => ({
			policy: lanePolicy,
			attemptCount: state.attempts,
			requiredCapabilities: ["read"],
		}),
		readFailure: async (row) =>
			row.snapshot.attemptId === "attempt-one"
				? {
						kind: "provider_credit_exhausted",
						attemptId: "attempt-one",
						executorId: "strong",
						writeReceiptRefs: ["provider:confirmed-write"],
						uncertainWriteRefs: ["provider:uncertain-write"],
					}
				: null,
		reconcileWrites: async () =>
			state.reconciled ? ["provider:uncertain-write"] : [],
		eligible: async () => state.authorized,
		continue: vi.fn(async () => ({
			workItemId: "work-one",
			previousAttemptId: "attempt-one",
			attemptId: "attempt-two",
			admissionId: "admission-two",
			hostAcknowledgmentRef: "host:ack",
		})),
	};
	f.source.executorRouter = router;
	f.source.readExecution = async (row) => ({
		attemptId: row.snapshot.attemptId!,
		outcome: null,
	});
	return {
		drive: f.drive,
		reload: f.reload,
		policy: lanePolicy,
		state,
		router,
	};
}

describe("credit exhaustion continuation", () => {
	it("durably checkpoints the same request and retains its owner until uncertain writes reconcile", async () => {
		const f = await routingFixture();
		let row = await f.drive();
		expect(row?.snapshot.laneCheckpoint).toMatchObject({
			status: "reconcile",
			previousAttemptId: "attempt-one",
			writeReceiptRefs: ["provider:confirmed-write"],
		});
		expect(row?.nextOwner).toBe(policy.nextOwner);
		expect(row?.nextAction).toBe("lane_reconcile");
		expect(f.router.continue).not.toHaveBeenCalled();
		f.state.reconciled = true;
		row = await f.drive();
		expect(row?.id).toBe(scope.id);
		expect(row?.snapshot.workItemId).toBe("work-one");
		expect(row?.snapshot.attemptId).toBe("attempt-two");
		expect(row?.snapshot.laneCheckpoint).toMatchObject({
			status: "continued",
			successorExecutorId: "cheap",
			reconciledRefs: ["provider:uncertain-write"],
		});
		await f.drive();
		expect(f.router.continue).toHaveBeenCalledTimes(1);
	});

	it("reuses the persisted dispatch key after a lost response at the attempt limit", async () => {
		const f = await routingFixture();
		f.state.reconciled = true;
		const dispatch = vi.mocked(f.router.continue);
		dispatch.mockRejectedValueOnce(new Error("lost continuation response"));
		await expect(f.drive()).rejects.toThrow("lost continuation response");
		const checkpoint = (await f.reload())?.snapshot.laneCheckpoint;
		expect(checkpoint).toMatchObject({
			status: "dispatching",
			key: expect.any(String),
		});
		// The successor already consumed the final allowed Attempt before the reply was lost.
		f.state.attempts = f.policy.maxAttempts;
		const row = await f.drive();
		expect(row?.snapshot.attemptId).toBe("attempt-two");
		expect(dispatch.mock.calls.map(([, sent]) => sent.key)).toEqual([
			checkpoint!.key,
			checkpoint!.key,
		]);
	});

	it.each(["price", "capability", "budget", "depth", "attempts"])(
		"withholds continuation when %s is unavailable",
		async (mode) => {
			const f = await routingFixture();
			f.state.reconciled = true;
			if (mode === "price") f.policy.executors[1]!.costMicros = null;
			if (mode === "capability") f.policy.executors[1]!.capabilities = [];
			if (mode === "budget") f.state.authorized = false;
			if (mode === "depth") f.policy.delegationDepth = 3;
			if (mode === "attempts") f.state.attempts = 3;
			const row = await f.drive();
			expect(row?.snapshot.attemptId).toBe("attempt-one");
			expect(f.router.continue).not.toHaveBeenCalled();
		},
	);
});
