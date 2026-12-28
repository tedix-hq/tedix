import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/context";
import { reconcileRuns } from "./kernel-run-reconcile";

const state = vi.hoisted(() => ({
	run: {} as Record<string, unknown>,
	submission: {} as Record<string, unknown>,
	observation: {
		readAvailable: false,
		summary: null as Record<string, unknown> | null,
	},
	transition: vi.fn(async () => true),
	claim: vi.fn(async () => true),
	startAttempt: vi.fn(async () => ({})),
	schedule: vi.fn(async () => undefined),
	settle: vi.fn(async () => undefined),
	read: vi.fn(),
}));

vi.mock("@tedix/db/queries/kernel-do-storage", () => ({
	listKernelRunsByStatus: async () => [],
	getKernelRunForRecovery: async () => state.run,
	transitionKernelRunForRecovery: (...args: unknown[]) =>
		state.transition(...args),
	claimUnroutedKernelRunForRedrive: (...args: unknown[]) =>
		state.claim(...args),
}));
vi.mock("@tedix/db/queries/runtime-submissions/attempts", () => ({
	startAttempt: (...args: unknown[]) => state.startAttempt(...args),
}));
vi.mock("@tedix/db/queries/runtime-submissions/read-models", () => ({
	listStaleRunningSubmissions: async () => [state.submission],
	listPendingReservedSubmissions: async () => [],
}));
vi.mock("./kernel-lazy", async (importOriginal) => ({
	...(await importOriginal<typeof import("./kernel-lazy")>()),
	loadRuntimeSubmissionBridge: async () => ({
		...(await import("./runtime-submission-bridge")),
		settleKernelSubmission: state.settle,
	}),
	loadKernelChildRunSummary: async () => ({
		readSingleChildRunObservation: async (...args: unknown[]) => {
			state.read(...args);
			return state.observation;
		},
	}),
}));

function sweep() {
	return reconcileRuns(
		{
			turnContext: async () => ({ db: {} }) as BaseContext,
			schedule: state.schedule,
			ensureReconciliationSchedule: vi.fn(),
		},
		{ organizationId: "org-test" },
	);
}

function expectFailedWithoutRedrive() {
	expect(state.claim).not.toHaveBeenCalled();
	expect(state.startAttempt).not.toHaveBeenCalled();
	expect(state.schedule).not.toHaveBeenCalled();
	expect(state.transition).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({
			patch: expect.objectContaining({ status: "failed" }),
		}),
	);
	expect(state.settle).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({ outcome: "failed" }),
	);
}

describe("delegated submission recovery observation", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		state.run = {
			id: "parent",
			conversationId: "home:test",
			status: "running",
			delegatedTediId: "tedi-test",
			childRunId: "child",
			updatedAt: "2000-01-01T00:00:00.000Z",
			metadata: {},
		};
		state.submission = {
			id: "submission",
			subjectKind: "kernel",
			runId: "parent",
			conversationId: "home:test",
			currentAttemptId: "attempt",
			updatedAt: "2000-01-01T00:00:00.000Z",
			abortRequestedAt: null,
		};
		state.observation = { readAvailable: false, summary: null };
	});
	it("does not fail or settle a delegated parent while its child ledger is unavailable", async () => {
		await sweep();
		expect(state.read).toHaveBeenCalledWith(expect.anything(), {
			organizationId: "org-test",
			tediId: "tedi-test",
			runId: "child",
		});
		expect(state.transition).not.toHaveBeenCalled();
		expect(state.settle).not.toHaveBeenCalled();
		state.observation.readAvailable = true;
		await sweep();
		expectFailedWithoutRedrive();
	});
	it.each(["failed", "completed"])(
		"leaves the submission unsettled when the transition to %s loses the race",
		async (status) => {
			state.observation = {
				readAvailable: true,
				summary:
					status === "completed" ? { childRunStatus: "completed" } : null,
			};
			state.transition.mockResolvedValueOnce(false);

			await sweep();

			expect(state.transition).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					expectedStatus: "running",
					patch: expect.objectContaining({ status }),
				}),
			);
			expect(state.settle).not.toHaveBeenCalled();
		},
	);
	it("honors operator abort despite an unavailable child ledger", async () => {
		state.submission.abortRequestedAt = "2026-01-01T00:00:00.000Z";
		await sweep();
		expect(state.transition).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				patch: expect.objectContaining({ status: "canceled" }),
			}),
		);
		expect(state.settle).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ outcome: "canceled", attemptId: "attempt" }),
		);
	});
});

describe("unrouted Home run recovery", () => {
	const redriveInput = {
		organizationId: "org-test",
		conversationId: "home:test",
		runId: "parent",
		userMessageId: "user-message",
		assistantMessageId: "assistant-message",
		content: "Close out the steward work",
		createdAt: "2000-01-01T00:00:00.000Z",
		assistantAt: "2000-01-01T00:00:00.001Z",
		completedAt: "2000-01-01T00:00:00.002Z",
		runtimeMetadata: {},
	};
	beforeEach(() => {
		vi.clearAllMocks();
		state.run = {
			id: "parent",
			conversationId: "home:test",
			status: "running",
			delegatedTediId: null,
			childRunId: null,
			updatedAt: "2000-01-01T00:00:00.000Z",
			metadata: { kernelRoute: null, redriveInput },
		};
		state.submission = {
			id: "submission",
			subjectKind: "kernel",
			runId: "parent",
			conversationId: "home:test",
			currentAttemptId: "attempt",
			updatedAt: "2000-01-01T00:00:00.000Z",
			abortRequestedAt: null,
			attemptCount: 1,
			maxRetry: 10,
		};
	});

	it("re-drives the same run when the stored route marker is null", async () => {
		await sweep();
		expect(state.claim).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				id: "parent",
				organizationId: "org-test",
				expectedStatus: "running",
				patch: expect.objectContaining({
					metadata: expect.objectContaining({
						kernelRoute: null,
						redriveCount: 1,
					}),
				}),
			}),
		);
		expect(state.startAttempt).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			{
				submissionId: "submission",
				organizationId: "org-test",
				recovered: true,
			},
		);
		expect(state.schedule).toHaveBeenCalledExactlyOnceWith(
			expect.any(Number),
			"runPlannerStep",
			expect.objectContaining({
				...redriveInput,
				runRowMetadata: expect.objectContaining({ redriveCount: 1 }),
			}),
		);
		expect(state.transition).not.toHaveBeenCalled();
		expect(state.settle).not.toHaveBeenCalled();
	});
	it.each([
		["absent", { redriveInput }],
		["already set", { kernelRoute: { kind: "delegate" }, redriveInput }],
		[
			"null but the saved turn lost its message",
			{
				kernelRoute: null,
				redriveInput: { ...redriveInput, content: undefined },
			},
		],
	] as const)(
		"fails without re-driving when the route marker is %s",
		async (_, metadata) => {
			state.run.metadata = metadata;
			await sweep();
			expectFailedWithoutRedrive();
		},
	);
	it("does nothing when the run is routed or finished while the sweep runs", async () => {
		state.claim.mockResolvedValueOnce(false);
		await sweep();
		expect(state.claim).toHaveBeenCalledTimes(1);
		expect(state.startAttempt).not.toHaveBeenCalled();
		expect(state.schedule).not.toHaveBeenCalled();
		expect(state.transition).not.toHaveBeenCalled();
		expect(state.settle).not.toHaveBeenCalled();
	});
});
