import { createRouterClient } from "@orpc/server";
import * as skillCrudQueries from "@tedix/db/queries/cognitive/skill-crud";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { kernelRuntimeContractRouter } from "./kernel-runtime";
import { respondKernelDelegationRecommendationApprovalCore } from "./kernel-runtime/delegation-recommendation-approval";
import { predictAgentRunId } from "./kernel/runtime-shared";
import { kernelRuntimeTestHooks } from "./kernel-runtime/policy-normalization";
import {
	proposeCodemodeExecuteImpl,
	proposeRepoCommitImpl,
} from "./kernel-runtime/codemode-repo-proposals";
import { resolveKernelWorkstationAttachWorkOrder } from "./kernel-runtime/workstation-attach";
import { settleHomeToolWriteApproval } from "./kernel/write-approval-settlement";

import {
	ORG_ID,
	childRuntimeEvent,
	NATIVE_EXECUTION_REQUIREMENT,
	type WorkItemRow,
	type WorkAttemptRow,
	normalizeKernelConversationInsert,
	normalizeKernelRuntimeEventInsert,
	normalizeKernelRuntimeRunInsert,
	normalizeWorkItemInsert,
	runningWorkAttempt,
	createKernelRuntimeDb,
	createContext,
	createKernelRuntimeClient,
} from "./__tests__/kernel-runtime-db";

function recordOriginalChildStop(
	db: ReturnType<typeof createKernelRuntimeDb>,
	runId: string,
	originalRequest?: string,
) {
	const run = db.runs.find((row) => row.id === runId)!;
	const order = run.metadata?.delegationWorkOrder as
		| Record<string, unknown>
		| undefined;
	const source =
		originalRequest ??
		(typeof order?.sourceContent === "string"
			? order.sourceContent
			: "Original request");
	db.events.push(
		normalizeKernelRuntimeEventInsert({
			id: `input-${runId}`,
			organizationId: ORG_ID,
			conversationId: run.conversationId,
			runId,
			kind: "message.received",
			payload: { role: "user", content: source },
		}),
	);
	run.childRunId ??= `child-${runId}`;
	db.runtimeEvents.push(
		childRuntimeEvent({
			id: `terminal-${runId}`,
			createdAt: "2026-06-20T08:01:00.000Z",
			kind: "run.failed",
			runId: run.childRunId,
			tediId: run.delegatedTediId!,
			payload: { status: "failed" },
		}),
	);
}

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

describe("enqueueMessage routing composition (needs × capability)", () => {
	it.each([
		{ delegateToTediId: "tedi-cto-agent" },
		{ executionPolicy: "observe_only" as const },
	])(
		"members cannot force dispatch or override execution policy: %j",
		async (input) => {
			const db = createKernelRuntimeDb();
			const client = createKernelRuntimeClient({
				...createContext(db, { userSub: "member-1" }),
				authType: "user",
				apiKey: undefined,
				userRole: "member",
			});
			const runner = vi.fn();
			kernelRuntimeTestHooks.setDelegateRunnerForTest(runner);
			await expect(
				client.enqueueMessage({
					conversationId: "home:test",
					content: "Research",
					...input,
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(runner).not.toHaveBeenCalled();
			expect(db.approvals).toHaveLength(0);
		},
	);

	it("refuses forced delegation to a tedi from another organization", async () => {
		const db = createKernelRuntimeDb();
		db.tediRows.find((row) => row.id === "tedi-cto-agent")!.organizationId =
			"foreign-org";
		const client = createKernelRuntimeClient({
			...createContext(db, { userSub: "admin-1" }),
			authType: "user",
			apiKey: undefined,
			userRole: "admin",
		});
		const runner = vi.fn();
		kernelRuntimeTestHooks.setDelegateRunnerForTest(runner);

		await expect(
			client.enqueueMessage({
				conversationId: "home:test",
				content: "Do not dispatch",
				delegateToTediId: "tedi-cto-agent",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(runner).not.toHaveBeenCalled();
		expect(db.workAttemptRows).toHaveLength(0);
	});

	it("reuses an existing Work Item for native delegation without creating a wrapper", async () => {
		const db = createKernelRuntimeDb();
		const workItemId = "5eed0009-0000-4000-8000-000000000009";
		db.workItemRows.push(
			normalizeWorkItemInsert({
				id: workItemId,
				orgId: ORG_ID,
				title: "Existing graph lens task",
				disposition: "accepted",
				workKind: "coding",
				accountableOwnerType: "tedi",
				accountableOwnerId: "tedi-cto-agent",
				priority: "normal",
				workClass: "maintenance",
				// Mock-db data only: createKernelRuntimeDb does not evaluate the
				// activePurposeContext expiry filter (probed with a past date), so
				// this literal never meets the wall clock. Not a time bomb.
				purposeExceptionExpiresAt: "2026-08-01T00:00:00.000Z",
				metadata: { existingCanonicalItem: true },
				createdAt: "2026-07-21T00:00:00.000Z",
			}),
		);
		const client = createKernelRuntimeClient(createContext(db));
		const delegateRunner = vi.fn(
			async (input: {
				childRunId: string;
				content: string;
				metadata: Record<string, unknown>;
			}) => ({
				childConversationId: "agent:main:main",
				childRunId: input.childRunId,
				status: "queued" as const,
			}),
		);
		kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);

		const result = await client.enqueueMessage({
			conversationId: "home:test",
			content: "Implement the remaining graph lens",
			delegateToTediId: "tedi-cto-agent",
			idempotencyKey: "comp-test-existing-native",
			metadata: { workItemId },
		});

		expect(db.workItemRows).toHaveLength(1);
		expect(db.workItemRows[0]).toMatchObject({
			id: workItemId,
			accountableOwnerId: "tedi-cto-agent",
			disposition: "accepted",
			metadata: {
				existingCanonicalItem: true,
			},
		});
		expect(db.workAttemptRows).toHaveLength(1);
		expect(db.workAttemptRows[0]).toMatchObject({
			workItemId,
			executorId: "tedi-cto-agent",
		});
		expect(delegateRunner).toHaveBeenCalledTimes(1);
		expect(delegateRunner.mock.calls[0]?.[0]).toMatchObject({
			metadata: { workItemId, executionSurface: "native" },
		});
		expect(delegateRunner.mock.calls[0]?.[0].content).toContain(
			`Work Item: ${workItemId}`,
		);
		expect(result.run.metadata).toMatchObject({ workItemId });
		expect(db.approvals).toHaveLength(0);
	});

	it("fails closed when the requested canonical Work Item belongs to another tedi", async () => {
		const db = createKernelRuntimeDb();
		const workItemId = "5eed0009-0000-4000-8000-000000000009";
		db.workItemRows.push(
			normalizeWorkItemInsert({
				id: workItemId,
				orgId: ORG_ID,
				title: "Already assigned task",
				disposition: "accepted",
				workKind: "coding",
				priority: "normal",
				accountableOwnerType: "tedi",
				accountableOwnerId: "tedi-cpo",
				workClass: "maintenance",
				// Mock-db data only: createKernelRuntimeDb does not evaluate the
				// activePurposeContext expiry filter (probed with a past date), so
				// this literal never meets the wall clock. Not a time bomb.
				purposeExceptionExpiresAt: "2026-08-01T00:00:00.000Z",
				createdAt: "2026-07-21T00:00:00.000Z",
			}),
		);
		const client = createKernelRuntimeClient(createContext(db));
		const delegateRunner = vi.fn();
		kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);

		await expect(
			client.enqueueMessage({
				conversationId: "home:test",
				content: "Take somebody else's item",
				delegateToTediId: "tedi-cto-agent",
				idempotencyKey: "comp-test-existing-conflict",
				metadata: { workItemId },
			}),
		).rejects.toThrow(`Work Item ${workItemId} is unavailable`);
		expect(db.workItemRows).toHaveLength(1);
		expect(db.workAttemptRows).toHaveLength(0);
		expect(delegateRunner).not.toHaveBeenCalled();
	});

	it("(b) capable target + needsEmbodiedSurface:true → workstation (workstationAttach true)", async () => {
		// Same workstation-capable tedi; metadata carries needsEmbodiedSurface:true
		// → WORKSTATION-attach work order (requires_approval before dispatch).
		const db = createKernelRuntimeDb();
		const context = createContext(db) as BaseContext & {
			waitUntilPromises: Promise<unknown>[];
		};
		const workItemId = "5eed0009-0000-4000-8000-000000000009";
		db.workItemRows.push(
			normalizeWorkItemInsert({
				id: workItemId,
				orgId: ORG_ID,
				title: "Existing workstation coding task",
				disposition: "accepted",
				workKind: "coding",
				accountableOwnerType: "tedi",
				accountableOwnerId: "tedi-cto-agent",
				priority: "normal",
				workClass: "maintenance",
				// Mock-db data only: createKernelRuntimeDb does not evaluate the
				// activePurposeContext expiry filter (probed with a past date), so
				// this literal never meets the wall clock. Not a time bomb.
				purposeExceptionExpiresAt: "2026-08-01T00:00:00.000Z",
				metadata: {
					existingCanonicalItem: true,
					executionRequirement: {
						surface: "workstation",
						requiredCapabilities: [
							"repository_read",
							"repository_edit",
							"tests",
						],
						fallbackSurface: null,
						prohibitedSurfaces: ["native", "managed_job"],
						satisfiable: true,
						reason: "canonical repository Work Item requirement",
					},
				},
				createdAt: "2026-07-21T00:00:00.000Z",
			}),
		);
		const client = createKernelRuntimeClient(context);
		const delegateRunner = vi.fn(
			async (input: { childRunId: string; content: string }) => ({
				childRunId: input.childRunId,
				status: "queued" as const,
			}),
		);
		kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);

		const result = await client.enqueueMessage({
			conversationId: "home:test",
			content: "Write and run a migration script in the repo",
			delegateToTediId: "tedi-cto-agent",
			idempotencyKey: "comp-test-b",
			metadata: { needsEmbodiedSurface: true, workItemId },
		});
		await Promise.all(context.waitUntilPromises);

		// Workstation path → approval gate before dispatch; runner not called yet.
		expect(delegateRunner).not.toHaveBeenCalled();
		expect(result).toMatchObject({
			status: "requires_approval",
			run: {
				status: "requires_approval",
				delegatedTediId: "tedi-cto-agent",
			},
		});
		expect(db.workItemRows).toHaveLength(1);
		expect(db.workItemRows[0]).toMatchObject({
			id: workItemId,
			accountableOwnerId: "tedi-cto-agent",
			disposition: "accepted",
			metadata: {
				existingCanonicalItem: true,
			},
		});
		expect(db.workAttemptRows).toHaveLength(1);
		expect(db.workAttemptRows[0]).toMatchObject({
			workItemId,
			executorId: "tedi-cto-agent",
			runtimeState: "running",
		});
		expect(result.run.metadata).toMatchObject({
			workItemId,
			delegationWorkOrder: {
				workItemId,
				executionRequirement: {
					surface: "workstation",
					requiredCapabilities: ["repository_read", "repository_edit", "tests"],
					prohibitedSurfaces: ["native", "managed_job"],
				},
			},
		});
		expect(db.approvals).toHaveLength(1);
		expect(db.approvals[0]).toMatchObject({
			actionType: "workstation.attach",
			tediId: "tedi-cto-agent",
		});
		expect(db.harnessSubjectTraceBundleRows).toHaveLength(1);
		const trace = db.harnessSubjectTraceBundleRows[0]!;
		expect(trace).toMatchObject({
			runId: result.run.id,
			outcome: "escalated",
			metadata: {
				bodyExecutionResult: {
					structuredResult: { approvalRequestId: db.approvals[0]!.id },
				},
			},
		});
		expect(
			db.events
				.filter((event) => trace.eventIds.includes(event.id))
				.map((event) => event.kind),
		).toEqual(["message.completed", "approval.requested"]);
	});

	it("retryRun creates a fresh run with the full request and canonical Work Item", async () => {
		const db = createKernelRuntimeDb();
		const context = createContext(db);
		const client = createKernelRuntimeClient(context);

		const failedRunId = "retry-test-failed-1";
		const delegatedTediId = "tedi-cpo";
		const workItemId = "11111111-1111-4111-8111-111111111111";
		const originalRequest = `Please run the quarterly capacity analysis for Q3.\n${"Scope context. ".repeat(300)}\nAcceptance: retain the independent oracle and both merge parents.`;
		const delegationWorkOrder = {
			workItemId,
			objective: "Run the quarterly capacity analysis",
			sourceContent: "Please run the quarterly…",
		};
		db.runs.push(
			normalizeKernelRuntimeRunInsert({
				id: failedRunId,
				organizationId: ORG_ID,
				conversationId: "home:retry-test",
				status: "failed",
				delegatedTediId,
				childRunId: "child-failed-1",
				childConversationId: "agent:main:main",
				runtimeMetadata: { requiredProofKind: "code" },
				metadata: {
					delegatedTediId,
					delegationWorkOrder,
					source: "kernelRuntime.enqueueMessage",
				},
				createdAt: "2026-06-20T08:00:00.000Z",
				updatedAt: "2026-06-20T08:01:00.000Z",
			}),
		);

		const delegateRunner = vi.fn(
			async (input: { childRunId: string; delegateToTediId: string }) => ({
				childConversationId: "agent:main:main",
				childRunId: input.childRunId,
				status: "queued" as const,
			}),
		);
		kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);

		recordOriginalChildStop(db, failedRunId, originalRequest);
		const originalEvent = db.events.pop()!;
		await expect(client.retryRun({ runId: failedRunId })).rejects.toThrow(
			/original request is unavailable/,
		);
		expect(delegateRunner).not.toHaveBeenCalled();
		expect(db.runs).toHaveLength(1);
		db.events.push(originalEvent);
		const result = await client.retryRun({ runId: failedRunId });

		expect(result.newRunId).not.toBe(failedRunId);
		expect(result.run.id).toBe(result.newRunId);
		expect(delegateRunner).toHaveBeenCalledTimes(1);
		const dispatch = delegateRunner.mock.calls[0]?.[0];
		expect(dispatch?.content).toContain(originalRequest);
		expect(dispatch).toMatchObject({
			delegateToTediId: delegatedTediId,
			metadata: {
				workItemId,
				requiredProofKind: "code",
				retriedFromRunId: failedRunId,
			},
		});
		expect(result.run.metadata).toMatchObject({ workItemId });
		expect(result.run.runtime?.metadata).toMatchObject({
			workItemId,
			requiredProofKind: "code",
		});
		expect(db.runs).toMatchObject([
			{ id: failedRunId, status: "failed" },
			{
				id: result.newRunId,
				status: "queued",
				metadata: { retriedFromRunId: failedRunId },
			},
		]);
		expect(db.auditRows).toContainEqual(
			expect.objectContaining({
				action: "kernel.run.retried",
				resourceId: result.newRunId,
				metadata: expect.objectContaining({
					workItemId,
					retriedFromRunId: failedRunId,
				}),
			}),
		);
	});

	it("retryRun restarts a stopped delegation and still refuses a live one", async () => {
		const db = createKernelRuntimeDb();
		const context = createContext(db);
		const client = createKernelRuntimeClient(context);
		const delegatedTediId = "tedi-cpo";
		const seed = (id: string, status: "canceled" | "running") =>
			db.runs.push(
				normalizeKernelRuntimeRunInsert({
					id,
					organizationId: ORG_ID,
					conversationId: "home:retry-stopped",
					status,
					delegatedTediId,
					childRunId: `child-${id}`,
					childConversationId: "agent:main:main",
					metadata: {
						delegatedTediId,
						delegationWorkOrder: {
							objective: "Summarize the weekly threads",
							sourceContent: "Summarize the weekly threads.",
						},
					},
					createdAt: "2026-06-20T08:00:00.000Z",
					updatedAt: "2026-06-20T08:01:00.000Z",
				}),
			);
		seed("retry-stopped-1", "canceled");
		seed("retry-live-1", "running");
		kernelRuntimeTestHooks.setDelegateRunnerForTest(
			vi.fn(async (input: { childRunId: string }) => ({
				childConversationId: "agent:main:main",
				childRunId: input.childRunId,
				status: "queued" as const,
			})),
		);

		recordOriginalChildStop(db, "retry-stopped-1");
		const result = await client.retryRun({ runId: "retry-stopped-1" });
		expect(result.newRunId).not.toBe("retry-stopped-1");
		expect(result.run.status).toBe("queued");
		await expect(client.retryRun({ runId: "retry-live-1" })).rejects.toThrow(
			/only failed or stopped runs can be retried/,
		);
	});

	it.each([null, "tedi-cpo"])(
		"retryRun refuses a failed run with target %j and no work order",
		async (delegatedTediId) => {
			const db = createKernelRuntimeDb();
			db.runs.push(
				normalizeKernelRuntimeRunInsert({
					id: "failed-without-work-order",
					organizationId: ORG_ID,
					conversationId: "home:retry-test",
					status: "failed",
					delegatedTediId,
				}),
			);
			const runner = vi.fn();
			kernelRuntimeTestHooks.setDelegateRunnerForTest(runner);
			const client = createKernelRuntimeClient(createContext(db));

			await expect(
				client.retryRun({ runId: "failed-without-work-order" }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			expect(runner).not.toHaveBeenCalled();
			expect(db.runs).toHaveLength(1);
		},
	);

	it("retryRun records a dispatch failure as a terminal failed run", async () => {
		const db = createKernelRuntimeDb();
		const context = createContext(db);
		const client = createKernelRuntimeClient(context);

		const failedRunId = "retry-dispatch-fail-1";
		db.runs.push(
			normalizeKernelRuntimeRunInsert({
				id: failedRunId,
				organizationId: ORG_ID,
				conversationId: "home:retry-dispatch-fail",
				status: "failed",
				delegatedTediId: "tedi-cpo",
				metadata: {
					delegatedTediId: "tedi-cpo",
					delegationWorkOrder: {
						objective: "Run the analysis",
						sourceContent: "Please run the analysis.",
					},
				},
				createdAt: "2026-06-20T08:00:00.000Z",
				updatedAt: "2026-06-20T08:01:00.000Z",
			}),
		);

		// Stub the delegate runner to fail.
		kernelRuntimeTestHooks.setDelegateRunnerForTest(async () => ({
			childRunId: "child-dispatch-fail",
			childConversationId: undefined,
			error: "target runtime unavailable",
			status: "failed" as const,
		}));

		recordOriginalChildStop(db, failedRunId);
		const result = await client.retryRun({ runId: failedRunId });

		// New run exists but is itself failed (dispatch could not reach the target).
		expect(result.run.status).toBe("failed");
		expect(result.newRunId).not.toBe(failedRunId);

		const newRunRow = db.runs.find((r) => r.id === result.newRunId);
		expect(newRunRow?.status).toBe("failed");
	});
});

describe("proposeCodemodeExecute — delegated durable call", () => {
	it("idempotently repairs the same durable approval without duplicate cards", async () => {
		const db = createKernelRuntimeDb();
		db.runs.push(
			normalizeKernelRuntimeRunInsert({
				id: "home-durable-repair",
				organizationId: ORG_ID,
				conversationId: "home:durable",
				status: "running",
				delegatedTediId: "tedi-cto",
				childRunId: "tedi-cto:mcp:repair",
				metadata: {},
			}),
		);
		const input = {
			tediId: "tedi-cto",
			orgId: ORG_ID,
			conversationId: "cto:delegated",
			sessionKey: "home:durable",
			executionId: "exec-repair",
			codeHash: "hash-repair",
			approvalRequestId: "approval-repair-stable",
			executionMode: "durable_call" as const,
			homeRunId: "home-durable-repair",
			childRunId: "tedi-cto:mcp:repair",
			pendingSeq: 0,
			connector: "workspace",
			method: "write_file",
		};
		const first = await proposeCodemodeExecuteImpl(createContext(db), input);
		const repaired = await proposeCodemodeExecuteImpl(createContext(db), input);
		expect(repaired).toEqual(first);
		expect(db.approvals).toHaveLength(1);
		expect(db.approvals[0]).toMatchObject({
			actionType: "durable_code.call",
			status: "pending",
		});
		expect(db.runs[0]?.metadata).toMatchObject({
			approvalRequestId: first.approvalRequestId,
			durableCodeApproval: { executionId: input.executionId },
		});
		expect(
			db.auditRows.filter((row) => row.action === "approval.requested"),
		).toHaveLength(1);

		const run = db.runs[0];
		if (run) run.status = "completed";
		const approval = db.approvals[0];
		if (approval) approval.status = "approved";
		const afterApproval = await proposeCodemodeExecuteImpl(
			createContext(db),
			input,
		);
		expect(afterApproval.status).toBe("approved");
		expect(db.runs[0]?.status).toBe("completed");
	});
});

describe("proposeRepoCommit + settle-guard", () => {
	afterEach(() => {
		kernelRuntimeTestHooks.setKernelWriteExecutorForTest(null);
	});

	const BASE_INPUT = {
		revisionExpectation: {
			baseSha: "a".repeat(40),
			targetSha: null,
			exactTreeValidation: {
				version: "v1" as const,
				baseSha: "a".repeat(40),
				resultTreeSha: "b".repeat(40),
				orderedChangesDigest: "c".repeat(64),
				gateRecipeDigest: "d".repeat(64),
				processId: "test-check",
				terminalEvidenceRef: "r2://test/check/evidence.json",
				exitCode: 0 as const,
			},
		},
		tediId: "tedi-cpo",
		orgId: ORG_ID,
		conversationId: "home:repo-test",
		owner: "tedix",
		repo: "ops",
		baseRef: "abc1234567890123456789012345678901234567890".slice(0, 40),
		branch: "feat/add-widget",
		message: "add widget",
		openPr: false,
		prBase: null,
		changeSummary: {
			fileCount: 2,
			addedOrModified: ["src/widget.ts", "src/widget.test.ts"],
			deleted: [],
			totalBytes: 1024,
		},
		executionLedgerId: "exec-ledger-1",
		riskTier: "low" as const,
	};

	it("proposeRepoCommit persists reviewed heads without lowering symbolic-main risk", async () => {
		const db = createKernelRuntimeDb({
			policyPackRows: [
				{
					definition: {
						governancePolicy: { writeTier: { trustedTools: ["repo:*"] } },
					},
				},
			],
		});
		const revisionExpectation = BASE_INPUT.revisionExpectation;
		await proposeRepoCommitImpl(createContext(db), {
			...BASE_INPUT,
			baseRef: "main",
			riskTier: "low",
			revisionExpectation,
		});
		expect(db.approvals[0]?.payload).toMatchObject({
			baseRef: "main",
			riskTier: "high",
			revisionExpectation,
		});
		expect(db.approvals[0]?.status).toBe("pending");
		await expect(
			proposeRepoCommitImpl(createContext(createKernelRuntimeDb()), {
				...BASE_INPUT,
				revisionExpectation: { ...revisionExpectation, baseSha: "HEAD" },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("proposeRepoCommit records null (never a malformed anchor) when the caller sends no usable fingerprint", async () => {
		const db = createKernelRuntimeDb();
		const context = createContext(db);

		// A runtime that predates the field.
		await proposeRepoCommitImpl(context, BASE_INPUT);
		expect(db.approvals[0]?.payload).toMatchObject({
			changeFingerprint: null,
		});

		// A malformed value is dropped rather than stored: persisting it would
		// fail parseRepoCommitWritePayload and strand the commit forever.
		await proposeRepoCommitImpl(context, {
			...BASE_INPUT,
			changeFingerprint: "not-a-sha",
		});
		expect(db.approvals[1]?.payload).toMatchObject({
			changeFingerprint: null,
		});
	});

	it("returns the pending repository approval to its owning tedi", async () => {
		const context = createContext(createKernelRuntimeDb());
		const proposed = await proposeRepoCommitImpl(context, BASE_INPUT);
		const client = createRouterClient(kernelRuntimeContractRouter, {
			context: {
				...context,
				headers: new Headers({ "X-Service-Binding": "true" }),
			},
		});

		await expect(
			client.getRepoCommitApprovalStatus({
				approvalRequestId: proposed.approvalRequestId,
				tediId: BASE_INPUT.tediId,
			}),
		).resolves.toMatchObject({ status: "pending" });
	});

	it("FIX-3 repo_commit_write settle triggers tedi DO drain and never calls MCP executor", async () => {
		const db = createKernelRuntimeDb();
		const runtimeFetch = vi.fn(async () =>
			Response.json({ ok: true, drained: true }),
		);
		const context = createContext(db, {
			env: {
				TEDI_SERVICE: { fetch: runtimeFetch },
			},
		});

		const executor = vi.fn(async () => ({ ok: true as const, data: {} }));
		kernelRuntimeTestHooks.setKernelWriteExecutorForTest(
			executor as unknown as Parameters<
				typeof kernelRuntimeTestHooks.setKernelWriteExecutorForTest
			>[0],
		);

		const fakeApproval = {
			id: "approval-rc-guard",
			tediId: "tedi-cpo",
			orgId: ORG_ID,
			actionType: "home.tool_write",
			description: "Commit 1 file(s) to tedix/ops@feat/add-widget",
			payload: {
				kind: "repo_commit_write",
				organizationId: ORG_ID,
				tediId: "tedi-cpo",
				conversationId: "home:repo-test",
				homeRunId: null,
				owner: "tedix",
				repo: "ops",
				baseRef: "abc1234567890123456789012345678901234567890".slice(0, 40),
				branch: "feat/add-widget",
				message: "add widget",
				openPr: false,
				prBase: null,
				changeSummary: {
					fileCount: 1,
					addedOrModified: ["src/widget.ts"],
					deleted: [],
					totalBytes: 512,
				},
				riskTier: "low",
				executionLedgerId: "exec-ledger-guard",
			},
			status: "approved" as const,
			createdAt: "2026-06-21T10:00:00.000Z",
			expiresAt: "2026-06-22T10:00:00.000Z",
			resolvedAt: "2026-06-21T10:01:00.000Z",
			resolvedBy: "policy",
			resolution: "policy-trusted low-risk write repo:repo_commit",
			workflowId: null,
		};

		await settleHomeToolWriteApproval(context, {
			approval: fakeApproval,
			status: "approved",
		});
		await Promise.all(context.waitUntilPromises);

		expect(runtimeFetch).toHaveBeenCalledTimes(1);
		const [url, init] = runtimeFetch.mock.calls[0] ?? [];
		expect(String(url)).toContain("/__internal/repo-commit/drain");
		expect((init as RequestInit | undefined)?.method).toBe("POST");
		const drainHeaders = (init as RequestInit | undefined)?.headers as
			| Record<string, string>
			| undefined;
		expect(drainHeaders).toBeDefined();
		expect(drainHeaders?.["X-Service-Binding"]).toBe("true");
		expect(
			JSON.parse(String((init as RequestInit | undefined)?.body ?? "{}")),
		).toMatchObject({
			approvalRequestId: "approval-rc-guard",
			executionLedgerId: "exec-ledger-guard",
			status: "approved",
		});
		expect(executor).not.toHaveBeenCalled();
	});
});

it.each([
	"/retry 5eed0001",
	"/skill deploy-runbook\n/skill audit-costs\n\n/cancel abc",
])("refuses to enqueue an operator command in %j", async (content) => {
	const db = createKernelRuntimeDb();
	const client = createKernelRuntimeClient(createContext(db));
	await expect(
		client.enqueueMessage({
			conversationId: "home:test",
			content,
		}),
	).rejects.toThrow(/operator command, not a message/);
	expect(db.runs).toHaveLength(0);
	expect(db.workItemRows).toHaveLength(0);
});

it("refuses an unreadable skill reference before enqueuing the turn", async () => {
	const read = vi
		.spyOn(skillCrudQueries, "getSkillEntryBySlug")
		.mockResolvedValue(undefined);
	try {
		const db = createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		await expect(
			client.enqueueMessage({
				conversationId: "home:test",
				content: "/skill ghost\n\nship the widget",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(db.runs).toHaveLength(0);
	} finally {
		read.mockRestore();
	}
});

describe("workstation admission runtime identity", () => {
	function fixture(automatic: boolean) {
		const db = createKernelRuntimeDb();
		const target = db.tediRows.find((row) => row.id === "tedi-cto-agent")!;
		Object.assign(target, {
			isolateAgentId: "cto-rebind-1782139014003",
			runtimeStatus: "running",
		});
		const context = createContext(db, {
			env: { WORKSTATION_AUTO_DISPATCH_ENABLED: automatic ? "true" : "false" },
			...(automatic ? { userSub: "operator-1" } : {}),
		}) as BaseContext & { waitUntilPromises: Promise<unknown>[] };
		const client = createKernelRuntimeClient(context);
		const workItemId = crypto.randomUUID();
		db.workItemRows.push(
			normalizeWorkItemInsert({
				id: workItemId,
				orgId: ORG_ID,
				title: "Supervised workstation task",
				disposition: "accepted",
				accountableOwnerType: "tedi",
				accountableOwnerId: target.id,
				workKind: "coding",
				workClass: "maintenance",
				purposeExceptionExpiresAt: "2099-01-01T00:00:00.000Z",
				createdAt: new Date().toISOString(),
			}),
		);
		const delegateRunner = vi.fn(
			async (input: { childRunId: string; delegateToTediId: string }) => ({
				childRunId: predictAgentRunId({
					clientRequestId: input.childRunId,
					tediId: input.delegateToTediId,
				}),
				status: "queued" as const,
			}),
		);
		kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);
		const enqueue = async (homeRunId: string) => {
			const result = await client.enqueueMessage({
				conversationId: "home:test",
				content: "Run the bounded native command",
				delegateToTediId: target.id,
				idempotencyKey: homeRunId,
				metadata: { requireWorkstation: true, workItemId },
			});
			await Promise.all(context.waitUntilPromises);
			return result;
		};
		const approve = (homeRunId: string) => {
			const approval = db.approvals.find(
				(row) =>
					(row.payload as { homeRunId?: string } | null)?.homeRunId ===
					homeRunId,
			)!;
			approval.status = "approved";
			return resolveKernelWorkstationAttachWorkOrder(context, {
				approvalRequestId: approval.id,
				organizationId: ORG_ID,
				status: "approved",
			});
		};
		return {
			db,
			target,
			context,
			client,
			workItemId,
			delegateRunner,
			enqueue,
			approve,
		};
	}

	it("automatic dispatch admits the canonical runtime run before sending the unchanged delivery key", async () => {
		const f = fixture(true);
		await f.enqueue("identity-auto");
		expect(f.db.workAttemptRows).toHaveLength(1);
		expect(f.db.workAttemptRows[0]).toMatchObject({
			runId: "tedi-cto-agent:mcp:identity-auto_workstation_tedi-cto-agent",
			executorType: "tedi",
			executorId: "tedi-cto-agent",
			orgId: ORG_ID,
		});
		expect(f.delegateRunner).toHaveBeenCalledTimes(1);
		expect(f.delegateRunner.mock.calls[0]![0].childRunId).toBe(
			"identity-auto:workstation:tedi-cto-agent",
		);
		expect(
			f.db.runs.find((row) => row.id === "identity-auto")?.childRunId,
		).toBe(f.db.workAttemptRows[0]!.runId);
	});

	it("approved attachment dispatch uses the original exact admission without replacing its Attempt", async () => {
		const f = fixture(false);
		await f.enqueue("identity-approved");
		expect(f.delegateRunner).not.toHaveBeenCalled();
		const before = structuredClone(f.db.workAttemptRows[0]);
		expect(before).toMatchObject({
			runtimeState: "running",
			expiresAt: expect.any(String),
		});
		expect(before!.expiresAt! > new Date().toISOString()).toBe(true);
		const result = await f.approve("identity-approved");
		expect(f.db.workAttemptRows).toEqual([before]);
		expect(result.run.childRunId).toBe(
			"tedi-cto-agent:mcp:identity-approved_workstation_tedi-cto-agent",
		);
		expect(result.run.childRunId).toBe(before!.runId);
		expect(f.delegateRunner.mock.calls[0]![0].childRunId).toBe(
			"identity-approved:workstation:tedi-cto-agent",
		);
	});

	it.each([
		"raw_run",
		"wrong_executor",
		"expired",
		"terminal_attempt",
		"terminal_home",
		"missing_target",
		"cross_org_target",
	] as const)(
		"approved attachment fails closed for %s without rewriting authority or dispatching",
		async (failure) => {
			const f = fixture(false);
			const home = `identity-${failure}`;
			await f.enqueue(home);
			const attempt = f.db.workAttemptRows[0]!;
			if (failure === "raw_run")
				attempt.runId = `${home}:workstation:tedi-cto-agent`;
			if (failure === "wrong_executor") attempt.executorId = "tedi-cpo";
			if (failure === "expired") attempt.expiresAt = "2000-01-01T00:00:00.000Z";
			if (failure === "terminal_attempt") attempt.runtimeState = "completed";
			if (failure === "terminal_home")
				f.db.runs.find((row) => row.id === home)!.status = "canceled";
			if (failure === "missing_target")
				f.db.tediRows.splice(f.db.tediRows.indexOf(f.target), 1);
			if (failure === "cross_org_target") f.target.organizationId = "other-org";
			const before = structuredClone(f.db.workAttemptRows);
			const homeBefore = structuredClone(
				f.db.runs.find((row) => row.id === home),
			);
			await expect(f.approve(home)).rejects.toThrow();
			expect(f.delegateRunner).not.toHaveBeenCalled();
			expect(f.db.workAttemptRows).toEqual(before);
			expect(f.db.runs.find((row) => row.id === home)).toEqual(homeBefore);
		},
	);

	it.each(["2099-01-01T00:00:00.000Z", null, "not-a-date", ""])(
		"automatic reentry rejects a raw-key Attempt with expiry %j without changing it",
		async (expiresAt) => {
			const f = fixture(true);
			const attempt = {
				...runningWorkAttempt(
					f.workItemId,
					f.target.id,
					"identity-raw:workstation:tedi-cto-agent",
				),
				admissionId: "existing-admission",
				expiresAt,
			};
			f.db.workAttemptRows.push(attempt);
			const before = structuredClone(attempt);
			await expect(f.enqueue("identity-raw")).rejects.toThrow(
				/exact admitted runtime run/,
			);
			expect(f.delegateRunner).not.toHaveBeenCalled();
			expect(f.db.workAttemptRows).toEqual([before]);
		},
	);

	it("a valid expired Attempt permits fresh canonical admission without rewriting history", async () => {
		const f = fixture(true);
		const expired = {
			...runningWorkAttempt(
				f.workItemId,
				f.target.id,
				"identity-expired:workstation:tedi-cto-agent",
			),
			admissionId: "old-admission",
			expiresAt: "2000-01-01T00:00:00.000Z",
			// The lease sweep has already closed it, as the active-Attempt index requires.
			runtimeState: "expired",
			outcome: "expired",
			finishedAt: "2000-01-01T00:00:00.000Z",
		};
		f.db.workAttemptRows.push(expired);
		const before = structuredClone(expired);
		await f.enqueue("identity-expired");
		expect(f.db.workAttemptRows).toHaveLength(2);
		expect(f.db.workAttemptRows[0]).toEqual(before);
		expect(f.db.workAttemptRows[1]!.runId).toBe(
			"tedi-cto-agent:mcp:identity-expired_workstation_tedi-cto-agent",
		);
		expect(f.delegateRunner).toHaveBeenCalledTimes(1);
	});

	it.each(["requires_approval", "canceled"] as const)(
		"workstation recommendation with Home status %s preserves admission and terminal fences",
		async (status) => {
			const f = fixture(false);
			const homeRunId = "identity-recommendation";
			const workOrder = {
				id: `work-order:${homeRunId}`,
				objective: "Run the bounded native command",
				sourceContent: "Run the bounded native command",
				outputContract: "Return exact command output",
				targetTediId: f.target.id,
				executionRequirement: {
					surface: "workstation",
					requiredCapabilities: ["process"],
					fallbackSurface: null,
					prohibitedSurfaces: [],
					satisfiable: true,
					reason: "approved workstation task",
				},
			};
			const run = normalizeKernelRuntimeRunInsert({
				id: homeRunId,
				organizationId: ORG_ID,
				conversationId: "home:test",
				status,
				delegatedTediId: f.target.id,
				metadata: {
					workItemId: f.workItemId,
					homeDelegation: {
						targetTediId: f.target.id,
						status: "requires_approval",
						workOrder,
						decision: {
							mode: "needs_approval",
							canAutoDispatch: false,
							reason: "operator approval",
						},
					},
					delegationWorkOrder: workOrder,
				},
				createdAt: new Date().toISOString(),
			});
			f.db.runs.push(run);
			if (status === "canceled") {
				const before = structuredClone({
					runs: f.db.runs,
					events: f.db.events,
					workItems: f.db.workItemRows,
					attempts: f.db.workAttemptRows,
				});
				await expect(
					respondKernelDelegationRecommendationApprovalCore(f.context, {
						run,
						organizationId: ORG_ID,
						decision: "approve",
					}),
				).rejects.toThrow(/Terminal Home run/);
				expect(f.delegateRunner).not.toHaveBeenCalled();
				expect({
					runs: f.db.runs,
					events: f.db.events,
					workItems: f.db.workItemRows,
					attempts: f.db.workAttemptRows,
				}).toEqual(before);
				return;
			}
			const result = await respondKernelDelegationRecommendationApprovalCore(
				f.context,
				{ run, organizationId: ORG_ID, decision: "approve" },
			);
			expect(f.db.workAttemptRows).toHaveLength(1);
			expect(f.db.workAttemptRows[0]!.runId).toBe(
				"tedi-cto-agent:mcp:identity-recommendation_workstation_tedi-cto-agent",
			);
			expect(f.delegateRunner.mock.calls[0]![0].childRunId).toBe(
				"identity-recommendation:workstation:tedi-cto-agent",
			);
			expect(result.run.childRunId).toBe(f.db.workAttemptRows[0]!.runId);
		},
	);
});

describe("respondApproval — held Home delegation authority and agent review fence", () => {
	afterEach(() => {
		kernelRuntimeTestHooks.setDelegateRunnerForTest(null);
		kernelRuntimeTestHooks.setKernelForTest(null);
	});

	async function parkHeldDelegation(
		db: ReturnType<typeof createKernelRuntimeDb>,
		runId: string,
		agentReview?: Record<string, unknown>,
	) {
		kernelRuntimeTestHooks.setKernelForTest(
			vi.fn(async () => ({
				assistantContent: "I prepared a delegation to CPO.",
				route: {
					routeKind: "delegate_tedi" as const,
					rationale: "CPO owns product",
					risk: "high" as const,
					confidence: 0.9,
					effortClass: null,
					answer: null,
					targetTediId: "tedi-cpo",
					targetTediLabel: "CPO",
					toolIntent: null,
					workflowHint: null,
					clarifyingQuestion: null,
					evidenceExpectation: null,
				},
				delegation: {
					workOrder: {
						objective: "Review the roadmap",
						executionRequirement: NATIVE_EXECUTION_REQUIREMENT,
						outputContract: "Return a short summary",
						toolGuidance: [],
						boundaries: [],
						sourceContent: "Have CPO review the roadmap.",
						targetTediId: "tedi-cpo",
						targetTediLabel: "CPO",
					},
					decision: {
						canAutoDispatch: false,
						mode: "needs_approval",
						approvalRoute: "agent",
						reason: "route classified as high risk",
					},
					...(agentReview ? { agentReview } : {}),
				},
			})) as unknown as Parameters<
				typeof kernelRuntimeTestHooks.setKernelForTest
			>[0],
		);
		await createKernelRuntimeClient(createContext(db)).enqueueMessage({
			conversationId: "home:test",
			content: "Have CPO review the roadmap.",
			idempotencyKey: runId,
		});
		kernelRuntimeTestHooks.setDelegateRunnerForTest(
			vi.fn(async (input: { childRunId: string }) => ({
				childConversationId: "agent:main:main",
				childRunId: input.childRunId,
				status: "queued" as const,
			})),
		);
	}

	function serviceBindingClient(
		db: ReturnType<typeof createKernelRuntimeDb>,
		headers: Record<string, string>,
		member?: { role: string; status: string },
	) {
		(db as unknown as { query: unknown }).query = {
			organizationMembers: {
				findFirst: vi.fn(async () =>
					member ? { ...member, organizationId: ORG_ID } : undefined,
				),
			},
		};
		const context = createContext(db);
		return createKernelRuntimeClient({
			...context,
			apiKey: undefined,
			authType: undefined,
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": ORG_ID,
				"X-Tedix-Tedi-Scopes": "tedis:write tedis:read mcp:memory.admin",
				...headers,
			}),
		} as unknown as BaseContext);
	}

	const PENDING_REVIEW = {
		status: "pending",
		approverTediId: "tedi-cto",
		approverTediLabel: "CTO",
		proposalId: "proposal-1",
		workItemId: "wi-held-1",
		expiresAt: "2099-01-01T00:00:00.000Z",
	};

	it("refuses an operator without owner/admin authority", async () => {
		const db = createKernelRuntimeDb();
		await parkHeldDelegation(db, "held-member-1");
		const client = serviceBindingClient(
			db,
			{ "X-Tedix-Acting-User": "member-user" },
			{ role: "member", status: "active" },
		);
		await expect(
			client.respondApproval({ runId: "held-member-1", decision: "approve" }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("owner or admin"),
		});
		expect(db.workItemRows).toHaveLength(0);
	});

	it("refuses a tedi principal on the operator path", async () => {
		const db = createKernelRuntimeDb();
		await parkHeldDelegation(db, "held-tedi-1");
		const client = serviceBindingClient(db, {
			"X-Tedix-Tedi-Id": "tedi-cpo",
		});
		await expect(
			client.respondApproval({ runId: "held-tedi-1", decision: "approve" }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("Work approval plane"),
		});
		expect(db.workItemRows).toHaveLength(0);
	});

	it("lets an admin approve an ordinary held delegation", async () => {
		const db = createKernelRuntimeDb();
		await parkHeldDelegation(db, "held-admin-1");
		const client = serviceBindingClient(
			db,
			{ "X-Tedix-Acting-User": "admin-user" },
			{ role: "admin", status: "active" },
		);
		const result = await client.respondApproval({
			runId: "held-admin-1",
			decision: "approve",
		});
		expect(result.run.status).toBe("queued");
	});

	it("returns CONFLICT on approve while the agent review is pending, but allows reject", async () => {
		const db = createKernelRuntimeDb();
		await parkHeldDelegation(db, "held-pending-1", PENDING_REVIEW);
		const client = createKernelRuntimeClient(createContext(db));
		await expect(
			client.respondApproval({ runId: "held-pending-1", decision: "approve" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("awaiting CTO"),
		});
		expect(db.workItemRows).toHaveLength(0);

		const rejected = await client.respondApproval({
			runId: "held-pending-1",
			decision: "reject",
			note: "not now",
		});
		expect(rejected.run.status).toBe("canceled");
	});

	it.each([
		[
			"the review expired",
			{ ...PENDING_REVIEW, expiresAt: "2020-01-01T00:00:00.000Z" },
		],
		[
			"the approver declined",
			{ ...PENDING_REVIEW, status: "rejected", rationale: "frozen" },
		],
		[
			"the review was unavailable",
			{ ...PENDING_REVIEW, status: "unavailable", reason: "no tools" },
		],
	])("lets the operator approve once %s", async (_label, review) => {
		const db = createKernelRuntimeDb();
		await parkHeldDelegation(db, "held-fallback-1", review);
		const result = await createKernelRuntimeClient(
			createContext(db),
		).respondApproval({ runId: "held-fallback-1", decision: "approve" });
		expect(result.run.status).toBe("queued");
	});
});

describe("readConversationEvents", () => {
	it("pages the conversation's run-free events and excludes run-scoped events", async () => {
		const db = createKernelRuntimeDb();
		db.conversationIndexRows.push(
			normalizeKernelConversationInsert({
				id: `${ORG_ID}:home:conv-events`,
				organizationId: ORG_ID,
				conversationId: "home:conv-events",
				lastMessageAt: "2026-07-22T19:00:00.000Z",
			}),
		);
		db.events.push(
			normalizeKernelRuntimeEventInsert({
				id: "evt-title",
				organizationId: ORG_ID,
				conversationId: "home:conv-events",
				kind: "conversation.updated",
				payload: { title: "Renamed" },
				createdAt: "2026-07-22T19:01:00.000Z",
			}),
			normalizeKernelRuntimeEventInsert({
				id: "evt-pin",
				organizationId: ORG_ID,
				conversationId: "home:conv-events",
				kind: "conversation.updated",
				payload: { pinned: true },
				createdAt: "2026-07-22T19:02:00.000Z",
			}),
			normalizeKernelRuntimeEventInsert({
				id: "evt-run",
				organizationId: ORG_ID,
				conversationId: "home:conv-events",
				runId: "home-run-1",
				kind: "run.started",
				createdAt: "2026-07-22T19:03:00.000Z",
			}),
		);
		const result = await createKernelRuntimeClient(
			createContext(db),
		).readConversationEvents({ conversationId: "home:conv-events" });
		expect(result.events.map((event) => event.id)).toEqual([
			"evt-title",
			"evt-pin",
		]);
		expect(result.stream).toMatchObject({
			streamId: "home:conversation:home:conv-events",
			offset: 0,
			nextOffset: 2,
			closed: false,
		});
	});

	it("serves a deterministic terminal tombstone frame once the ledger is purged", async () => {
		const db = createKernelRuntimeDb();
		db.conversationIndexRows.push(
			normalizeKernelConversationInsert({
				id: `${ORG_ID}:home:deleted-conv`,
				organizationId: ORG_ID,
				conversationId: "home:deleted-conv",
				lastMessageAt: "2026-07-22T19:00:00.000Z",
				deletedAt: "2026-07-22T19:30:00.000Z",
			}),
		);
		// No event rows: deleteConversation purged the ledger, leaving the
		// content-free tombstone the terminal frame is derived from.
		const result = await createKernelRuntimeClient(
			createContext(db),
		).readConversationEvents({ conversationId: "home:deleted-conv" });
		expect(result.events).toHaveLength(1);
		const frame = result.events[0];
		expect(frame).toMatchObject({
			kind: "conversation.updated",
			conversationId: "home:deleted-conv",
			createdAt: "2026-07-22T19:30:00.000Z",
		});
		expect(frame?.id).toContain("deleted:2026-07-22T19:30:00.000Z");
		expect(frame?.payload).toMatchObject({
			conversation: { deletedAt: "2026-07-22T19:30:00.000Z" },
		});
		expect(result.stream).toMatchObject({
			offset: 0,
			nextOffset: 1,
			closed: true,
			terminalEventId: frame?.id,
		});
	});
});
