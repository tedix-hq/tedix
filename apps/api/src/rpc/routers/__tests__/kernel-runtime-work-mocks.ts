import { and, eq, isNull, sql } from "drizzle-orm";
import {
	workAttempts,
	workEvidence,
	workItems,
} from "@tedix/db/schema-pg/tables/work";
import * as kernelRequestQueries from "@tedix/db/queries/kernel-requests/home";
import * as homeRequestReconciliation from "../../../kernel/request-home-reconcile";
import * as kernelRequestPolicy from "../../../kernel/request-policy";
import { afterEach, vi } from "vite-plus/test";
import { kernelRuntimeTestHooks } from ".././kernel-runtime/kernel-test-hooks";
import { setKernelToolResultRetainerForTest } from ".././kernel/write-executor-hooks";
import type { KernelRuntimeDb } from "./kernel-runtime-db";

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
					(
						await (_db as KernelRuntimeDb).read(workAttempts, {
							where: and(
								eq(workAttempts.orgId, input.orgId),
								eq(workAttempts.workItemId, input.workItemId),
								eq(workAttempts.executorId, input.executorId),
								isNull(workAttempts.finishedAt),
							),
						})
					)[0]?.admissionId ?? `admission:${crypto.randomUUID()}`,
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
				const fixture = db as KernelRuntimeDb;
				const [workItem] = await fixture.read(workItems, {
					where: and(
						eq(workItems.orgId, input.orgId),
						eq(workItems.id, input.workItemId),
					),
				});
				if (!workItem) throw new Error(`Missing Work Item ${input.workItemId}`);
				const startedAt = input.startedAt ?? new Date().toISOString();
				// Like the real query, an active Attempt on the same admission resumes.
				const attempts = await fixture.read(workAttempts, {
					where: and(
						eq(workAttempts.orgId, input.orgId),
						eq(workAttempts.workItemId, input.workItemId),
					),
				});
				const active = attempts.find(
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
					attemptNumber:
						Math.max(0, ...attempts.map((row) => row.attemptNumber)) + 1,
					startedAt,
					heartbeatAt: startedAt,
					expiresAt: input.expiresAt ?? null,
					finishedAt: null,
					summary: null,
					version: 1,
					metadata: input.metadata ?? {},
				} satisfies typeof workAttempts.$inferInsert;
				await fixture.seed(workAttempts, [attempt]);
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
					const fixture = db as KernelRuntimeDb;
					const [attempt] = await fixture.pg
						.update(workAttempts)
						.set({
							outcome: input.outcome,
							runtimeState:
								input.outcome === "succeeded"
									? "finished"
									: input.outcome === "failed"
										? "failed"
										: "cancelled",
							finishedAt: input.settledAt ?? new Date().toISOString(),
							summary: input.summary ?? null,
							version: sql`${workAttempts.version} + 1`,
						})
						.where(eq(workAttempts.id, input.attemptId))
						.returning();
					if (!attempt)
						throw new Error(`Missing Work attempt ${input.attemptId}`);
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
			const fixture = db as KernelRuntimeDb;
			const [evidence] = await fixture.pg
				.insert(workEvidence)
				.values({
					id: crypto.randomUUID(),
					attemptId: input.attemptId ?? null,
					claimKey: input.claimKey,
					orgId: input.orgId,
					submittedByType: input.submittedBy.type,
					submittedById: input.submittedBy.id,
					submittedAt: input.submittedAt ?? new Date().toISOString(),
					digest: input.digest ?? null,
					disposition: "pending",
					kind: input.kind,
					metadata: input.metadata ?? {},
					uri: input.uri,
					workItemId: input.workItemId,
				})
				.returning();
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
			const fixture = db as KernelRuntimeDb;
			const [workItem] = await fixture.read(workItems, {
				where: and(
					eq(workItems.orgId, input.orgId),
					eq(workItems.id, input.workItemId),
				),
			});
			const evidenceRows = await fixture.read(workEvidence, {
				where: and(
					eq(workEvidence.orgId, input.orgId),
					eq(workEvidence.workItemId, input.workItemId),
					eq(workEvidence.attemptId, input.attemptId),
				),
			});
			return {
				data: evidenceRows.map((evidence) => ({ evidence, workItem })),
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
			const fixture = db as KernelRuntimeDb;
			const [item] = await fixture.pg
				.update(workItems)
				.set({ disposition: "completed" })
				.where(
					and(
						eq(workItems.orgId, input.orgId),
						eq(workItems.id, input.workItemId),
					),
				)
				.returning();
			if (!item) throw new Error(`Missing Work Item ${input.workItemId}`);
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
