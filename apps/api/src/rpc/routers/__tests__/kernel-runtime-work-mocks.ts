import * as kernelRequestQueries from "@tedix/db/queries/kernel-requests/home";
import * as homeRequestReconciliation from "../../../kernel/request-home-reconcile";
import * as kernelRequestPolicy from "../../../kernel/request-policy";
import { afterEach, vi } from "vite-plus/test";
import { kernelRuntimeTestHooks } from ".././kernel-runtime/kernel-test-hooks";
import { setKernelToolResultRetainerForTest } from ".././kernel/write-executor-hooks";
import {
	type WorkItemRow,
	type WorkAttemptRow,
} from ".././__tests__/kernel-runtime-db";

vi.mock(
	"@tedix/db/queries/work-items/admission-record",
	async (importOriginal) => {
		const original =
			await importOriginal<
				typeof import("@tedix/db/queries/work-items/admission-record")
			>();
		return {
			...original,
			prepareWorkAdmission: vi.fn(async (_db, input) => ({
				// Admission is idempotent only while its Attempt is active.
				id:
					(_db as { workAttemptRows: WorkAttemptRow[] }).workAttemptRows.find(
						(row) =>
							row.workItemId === input.workItemId &&
							row.executorId === input.executorId &&
							!row.finishedAt,
					)?.admissionId ?? `admission:${crypto.randomUUID()}`,
				expiresAt: new Date(
					Date.parse(input.now) + input.leaseTtlMs,
				).toISOString(),
				decision: "admitted" as const,
			})),
		};
	},
);

vi.mock("@tedix/db/queries/work-items/attempts", async (importOriginal) => {
	const original =
		await importOriginal<
			typeof import("@tedix/db/queries/work-items/attempts")
		>();
	return {
		...original,
		startWorkItemAttempt: vi.fn(
			async (
				db: unknown,
				input: {
					admissionId: string;
					executor: { type: "tedi" | "external_agent"; id: string };
					expiresAt?: string;
					metadata?: Record<string, unknown>;
					orgId: string;
					runId?: string;
					startedAt?: string;
					workItemId: string;
				},
			) => {
				const fake = db as {
					workAttemptRows: WorkAttemptRow[];
					workItemRows: WorkItemRow[];
				};
				const workItem = fake.workItemRows.find(
					(row) => row.id === input.workItemId,
				);
				if (!workItem) throw new Error(`Missing Work Item ${input.workItemId}`);
				const startedAt = input.startedAt ?? new Date().toISOString();
				// Like the real query, an active Attempt on the same admission resumes.
				const active = fake.workAttemptRows.find(
					(row) =>
						row.admissionId === input.admissionId &&
						["queued", "running", "waiting", "retrying"].includes(
							row.runtimeState,
						),
				);
				if (active) return { workItem, attempt: active, resumed: true };
				const attempt = {
					id: crypto.randomUUID(),
					admissionId: input.admissionId,
					workItemId: input.workItemId,
					orgId: input.orgId,
					executorType: input.executor.type,
					executorId: input.executor.id,
					executorSessionId: null,
					externalSessionKey: null,
					runId: input.runId ?? null,
					runtimeState: "running",
					outcome: null,
					attemptNumber: fake.workAttemptRows.length + 1,
					startedAt,
					heartbeatAt: startedAt,
					expiresAt: input.expiresAt ?? null,
					finishedAt: null,
					summary: null,
					version: 1,
					metadata: input.metadata ?? {},
				} as WorkAttemptRow;
				fake.workAttemptRows.push(attempt);
				return { workItem, attempt, resumed: false };
			},
		),
	};
});

vi.mock(
	"@tedix/db/queries/work-items/attempt-settlement",
	async (importOriginal) => {
		const original =
			await importOriginal<
				typeof import("@tedix/db/queries/work-items/attempt-settlement")
			>();
		return {
			...original,
			settleWorkItemAttempt: vi.fn(
				async (
					db: unknown,
					input: {
						attemptId: string;
						outcome: "succeeded" | "failed" | "cancelled";
						settledAt?: string;
						summary?: string;
					},
				) => {
					const fake = db as { workAttemptRows: WorkAttemptRow[] };
					const attempt = fake.workAttemptRows.find(
						(row) => row.id === input.attemptId,
					);
					if (!attempt)
						throw new Error(`Missing Work attempt ${input.attemptId}`);
					attempt.outcome = input.outcome;
					attempt.runtimeState =
						input.outcome === "succeeded"
							? "finished"
							: input.outcome === "failed"
								? "failed"
								: "cancelled";
					attempt.finishedAt = input.settledAt ?? new Date().toISOString();
					attempt.summary = input.summary ?? null;
					attempt.version += 1;
					return attempt;
				},
			),
		};
	},
);

vi.mock("@tedix/db/queries/work-items/evidence", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/work-items/evidence")
	>()),
	submitWorkItemEvidence: vi.fn(
		async (db: unknown, input: Record<string, any>) => {
			const fake = db as { workEvidenceRows: Array<Record<string, any>> };
			const evidence = {
				id: crypto.randomUUID(),
				attemptId: input.attemptId ?? null,
				claimKey: input.claimKey,
				digest: input.digest ?? null,
				disposition: "pending",
				kind: input.kind,
				metadata: input.metadata ?? {},
				uri: input.uri,
				workItemId: input.workItemId,
			};
			fake.workEvidenceRows.push(evidence);
			return evidence;
		},
	),
}));

vi.mock("@tedix/db/queries/work-items/projections", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/work-items/projections")
	>()),
	listOrgWorkEvidence: vi.fn(
		async (db: unknown, input: Record<string, any>) => {
			const fake = db as {
				workEvidenceRows: Array<Record<string, any>>;
				workItemRows: WorkItemRow[];
			};
			return {
				data: fake.workEvidenceRows
					.filter(
						(row) =>
							row.workItemId === input.workItemId &&
							row.attemptId === input.attemptId,
					)
					.map((evidence) => ({
						evidence,
						workItem: fake.workItemRows.find(
							(item) => item.id === evidence.workItemId,
						),
					})),
				nextCursor: null,
				observedAt: new Date().toISOString(),
			};
		},
	),
}));

vi.mock(
	"@tedix/db/queries/work-items/work-item-complete",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/work-items/work-item-complete")
		>()),
		completeWorkItem: vi.fn(async (db: unknown, input: Record<string, any>) => {
			const fake = db as { workItemRows: WorkItemRow[] };
			const item = fake.workItemRows.find((row) => row.id === input.workItemId);
			if (!item) throw new Error(`Missing Work Item ${input.workItemId}`);
			item.disposition = "completed";
			return item;
		}),
	}),
);

afterEach(() => {
	vi.mocked(kernelRequestQueries.getHomeKernelRequest).mockRestore?.();
	vi.mocked(kernelRequestPolicy.readKernelRequestPolicy).mockRestore?.();
	vi.mocked(
		homeRequestReconciliation.reconcileHomeKernelRequest,
	).mockRestore?.();
	kernelRuntimeTestHooks.setDelegateRunnerForTest(null);
	kernelRuntimeTestHooks.setChildSteerForwarderForTest(null);
	kernelRuntimeTestHooks.setChildStopperForTest(null);
	kernelRuntimeTestHooks.setDoTurnCancelerForTest(null);
	kernelRuntimeTestHooks.setKernelForTest(null);
	kernelRuntimeTestHooks.setKernelWriteProposalPlannerForTest(null);
	kernelRuntimeTestHooks.setKernelWriteExecutorForTest(null);
	setKernelToolResultRetainerForTest(null);
});
