import { sql } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import {
	kernelRuntimeRuns,
	kernelRuntimeEvents,
	chatDispatchIdempotency,
} from "../schema/cognitive-runtime";
import { workItems, workAttempts } from "../schema/work-items";
import { runtimeSubmissions } from "../schema/runtime-submissions";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { getKernelRuntimeRun } from "./kernel-run-reads";
import {
	transitionKernelRuntimeRunStatus,
	updateKernelRuntimeRunForOrg,
} from "./kernel-run-updates";
import {
	compareAndTouchKernelRuntimeRun,
	markHomeDelegationResolutionAdmissionFailed,
} from "./kernel-delegation-resolution-claims";
import {
	claimApprovedHomeDelegationResume,
	type ClaimApprovedHomeDelegationResumeParams,
} from "./kernel-home-delegation-resume-claim";
import {
	beginApprovedHomeDelegationResumeDispatch,
	recordApprovedHomeDelegationResumeDispatch,
	parseApprovedHomeDelegationResumeScope,
	recordApprovedHomeDelegationResumeStopOutcome,
} from "./kernel-home-delegation-resume-dispatch";

const oldStartedAt = "2026-11-03T09:00:00.000Z";

async function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// Seeds write historical Attempts directly; admission is not under test here.
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	const db = createDbClient(createD1Facade(sqlite, { maxBoundParams: 100 }));
	const expectedMetadata = {
		homeDelegation: {
			decision: { mode: "needs_approval", approvalRoute: "human" },
			workOrder: {
				targetTediId: "tedi-fixture",
				objective: "Original bounded task",
			},
		},
		keep: "untouched",
	};
	const at = "2026-11-04T09:00:00.000Z";
	await db.insert(workItems).values({
		id: "work-fixture",
		orgId: "org-fixture",
		title: "Existing Work",
		disposition: "accepted",
		version: 7,
		admissionSpecRevision: "spec-fixture",
		createdAt: at,
		updatedAt: at,
	});
	await db.insert(kernelRuntimeRuns).values({
		id: "run-fixture",
		organizationId: "org-fixture",
		conversationId: "conversation-fixture",
		status: "requires_approval",
		createdAt: at,
		updatedAt: at,
		startedAt: oldStartedAt,
		latestEventAt: at,
		metadata: expectedMetadata,
		runtimeMetadata: { workItemId: "work-fixture" },
	});
	await db.insert(kernelRuntimeEvents).values({
		id: "approval-event",
		organizationId: "org-fixture",
		conversationId: "conversation-fixture",
		runId: "run-fixture",
		kind: "approval.resolved",
		createdAt: at,
		payload: {
			status: "approved",
			resolvedBy: { type: "user", id: "original-human" },
			delegationWorkOrder: {
				targetTediId: "tedi-fixture",
				objective: "Original bounded task",
			},
		},
	});
	const params: ClaimApprovedHomeDelegationResumeParams = {
		organizationId: "org-fixture",
		runId: "run-fixture",
		conversationId: "conversation-fixture",
		expectedUpdatedAt: at,
		expectedLatestEventAt: at,
		expectedMetadata,
		approvalEventId: "approval-event",
		approvalResolvedAt: at,
		workItemId: "work-fixture",
		workItemVersion: 7,
		admissionSpecRevision: "spec-fixture",
		scopeDigest: "a".repeat(64),
		targetTediId: "tedi-fixture",
		expectedChildRunId: "child-fixture",
		claimId: "claim-fixture",
		now: "2026-11-04T09:05:00.000Z",
	};
	const read = () =>
		getKernelRuntimeRun(db, {
			id: params.runId,
			organizationId: params.organizationId,
		});
	// Durable abort intent recorded before the parent run status changes.
	const abort = () =>
		db.insert(runtimeSubmissions).values({
			id: "submission-fixture",
			organizationId: params.organizationId,
			subjectKind: "kernel",
			subjectId: "kernel:org-fixture",
			runId: params.runId,
			conversationId: params.conversationId,
			sourceKind: "home",
			status: "running",
			abortRequestedAt: params.now,
		});
	const normalClaim = (
		input: {
			expectedUpdatedAt?: string;
			claimId?: string;
			approvalEventId?: string;
			updatedAt?: string;
		} = {},
	) =>
		compareAndTouchKernelRuntimeRun(db, {
			id: params.runId,
			organizationId: params.organizationId,
			status: "requires_approval",
			expectedUpdatedAt: input.expectedUpdatedAt ?? params.expectedUpdatedAt,
			updatedAt: input.updatedAt ?? "2026-11-04T09:06:00.000Z",
			requireNoDelegationResumeClaim: true,
			delegationResolutionClaimId: input.claimId ?? "normal-owner",
			delegationApprovalEventId:
				input.approvalEventId ?? params.approvalEventId,
		});
	return { db, params, read, sqlite, abort, normalClaim };
}

describe("recorded Home approval resume claim", () => {
	it("claims the exact run and preserves original receipt, actor, scope and Work binding", async () => {
		const f = await fixture();
		const [beforeReceipt] = await f.db.select().from(kernelRuntimeEvents);
		const run = await claimApprovedHomeDelegationResume(f.db, f.params);
		expect(run?.metadata).toEqual({
			...f.params.expectedMetadata,
			homeDelegation: {
				...(f.params.expectedMetadata.homeDelegation as object),
				resolutionStatus: "approved",
				resolvedAt: f.params.approvalResolvedAt,
				resolution: null,
				resolvedBy: { type: "user", id: "original-human" },
			},
			delegationWorkOrder: {
				targetTediId: "tedi-fixture",
				objective: "Original bounded task",
			},
			homeDelegationResume: {
				version: 1,
				phase: "claimed",
				claimId: f.params.claimId,
				approvalEventId: f.params.approvalEventId,
				approvalResolvedAt: f.params.approvalResolvedAt,
				workItemId: f.params.workItemId,
				workItemVersion: 7,
				admissionSpecRevision: "spec-fixture",
				scopeDigest: f.params.scopeDigest,
				targetTediId: f.params.targetTediId,
				expectedChildRunId: f.params.expectedChildRunId,
				claimedAt: f.params.now,
			},
		});
		expect(run?.runtimeMetadata).toEqual({ workItemId: "work-fixture" });
		expect(run?.status).toBe("requires_approval");
		expect((await f.db.select().from(kernelRuntimeEvents))[0]).toEqual(
			beforeReceipt,
		);
	});
	it("lets only one of two actual concurrent claimants win", async () => {
		const f = await fixture();
		const results = await Promise.all([
			claimApprovedHomeDelegationResume(f.db, f.params),
			claimApprovedHomeDelegationResume(f.db, {
				...f.params,
				claimId: "other-claim",
			}),
		]);
		expect(results.filter(Boolean)).toHaveLength(1);
	});
	it.each(
		Object.entries({
			"run metadata":
				"UPDATE kernel_runtime_runs SET metadata=json_set(metadata,'$.keep','changed')",
			"run timestamp":
				"UPDATE kernel_runtime_runs SET updated_at='2026-11-04T09:01:00.000Z'",
			"fresh event":
				"UPDATE kernel_runtime_runs SET latest_event_at='2026-11-04T09:01:00.000Z'",
			child: "UPDATE kernel_runtime_runs SET child_run_id='child'",
			"delegated tedi":
				"UPDATE kernel_runtime_runs SET delegated_tedi_id='tedi'",
			"child conversation":
				"UPDATE kernel_runtime_runs SET child_conversation_id='child-conversation'",
			cancellation: "UPDATE kernel_runtime_runs SET status='canceled'",
			"existing claim":
				"UPDATE kernel_runtime_runs SET metadata=json_set(metadata,'$.homeDelegationResume',json('{}'))",
			"Work version": "UPDATE work_items SET version=8",
			"Work specification":
				"UPDATE work_items SET admission_spec_revision='new-spec'",
			"Work disposition": "UPDATE work_items SET disposition='completed'",
			"Work tenant": "UPDATE work_items SET org_id='other-org'",
			"receipt tenant":
				"UPDATE kernel_runtime_events SET organization_id='other-org'",
			"receipt run": "UPDATE kernel_runtime_events SET run_id='other-run'",
			"receipt conversation":
				"UPDATE kernel_runtime_events SET conversation_id='other-conversation'",
			"receipt rejection":
				"UPDATE kernel_runtime_events SET payload=json_set(payload,'$.status','rejected')",
			"receipt timestamp":
				"UPDATE kernel_runtime_events SET created_at='2026-11-04T09:01:00.000Z'",
			"selected binding":
				"UPDATE kernel_runtime_runs SET runtime_metadata=json_set(runtime_metadata,'$.workItemId','other-work')",
			"durable abort before status change": null,
		}),
	)("refuses a raced %s without rewriting any row", async (_name, mutation) => {
		const f = await fixture();
		if (mutation) f.sqlite.exec(mutation);
		else await f.abort();
		const before = await f.read();
		expect(await claimApprovedHomeDelegationResume(f.db, f.params)).toBeNull();
		expect(await f.read()).toEqual(before);
	});
	it("uses the saved runtime binding only when no current binding exists", async () => {
		const f = await fixture();
		const metadata = {
			...f.params.expectedMetadata,
			redriveInput: { runtimeMetadata: { workItemId: f.params.workItemId } },
		};
		await f.db.update(kernelRuntimeRuns).set({ metadata, runtimeMetadata: {} });
		f.params.expectedMetadata = metadata;
		expect(
			await claimApprovedHomeDelegationResume(f.db, f.params),
		).not.toBeNull();
	});
	it.each([
		"redriveInput.runtimeMetadata.workItemId",
		"homeDelegation.workOrder.workItemId",
	])("rejects conflicting persisted %s", async (path) => {
		const f = await fixture();
		await f.db.update(kernelRuntimeRuns).set({
			metadata: sql`json_set(${kernelRuntimeRuns.metadata}, ${"$." + path}, 'other-work')`,
		});
		const current = await f.read();
		f.params.expectedMetadata = current!.metadata!;
		expect(await claimApprovedHomeDelegationResume(f.db, f.params)).toBeNull();
	});
	it("supports a recorded null latest-event snapshot without treating it as a wildcard", async () => {
		const f = await fixture();
		await f.db.update(kernelRuntimeRuns).set({ latestEventAt: null });
		expect(await claimApprovedHomeDelegationResume(f.db, f.params)).toBeNull();
		expect(
			await claimApprovedHomeDelegationResume(f.db, {
				...f.params,
				expectedLatestEventAt: null,
			}),
		).not.toBeNull();
	});
	it("prevents a normal resolver that rereads the resumed snapshot from claiming it", async () => {
		const f = await fixture();
		const run = await claimApprovedHomeDelegationResume(f.db, f.params);
		expect(run).not.toBeNull();
		expect(await f.normalClaim({ expectedUpdatedAt: run!.updatedAt })).toBe(
			false,
		);
	});
	it("makes normal and resumed resolution mutually exclusive under concurrent calls", async () => {
		const f = await fixture();
		const [resume, normal] = await Promise.all([
			claimApprovedHomeDelegationResume(f.db, f.params),
			f.normalClaim(),
		]);
		expect(Number(!!resume) + Number(normal)).toBe(1);
	});
});

async function claimedFixture() {
	const f = await fixture();
	expect(
		await claimApprovedHomeDelegationResume(f.db, f.params),
	).not.toBeNull();
	const dispatch = { ...f.params };
	const record = {
		...dispatch,
		outcome: "acknowledged" as const,
		observedChildRunId: "child-fixture",
		childConversationId: "child-conversation",
	};
	const stop = {
		...dispatch,
		stopAttemptId: "stop-fixture",
		outcome: "attempted" as const,
	};
	return { ...f, dispatch, record, stop };
}

describe("recorded Home approval dispatch fence", () => {
	it("reserves only one actual concurrent send", async () => {
		const f = await claimedFixture();
		const results = await Promise.all([
			beginApprovedHomeDelegationResumeDispatch(f.db, f.dispatch),
			beginApprovedHomeDelegationResumeDispatch(f.db, f.dispatch),
		]);
		expect(results.filter(Boolean)).toHaveLength(1);
	});
	it.each(
		Object.entries({
			cancel: "UPDATE kernel_runtime_runs SET status='canceled'",
			"Work version": "UPDATE work_items SET version=8",
			"Work specification":
				"UPDATE work_items SET admission_spec_revision='changed'",
			claim:
				"UPDATE kernel_runtime_runs SET metadata=json_set(metadata,'$.homeDelegationResume.claimId','foreign')",
			target:
				"UPDATE kernel_runtime_runs SET metadata=json_set(metadata,'$.homeDelegation.workOrder.targetTediId','foreign')",
			abort: null,
		}),
	)("denies send after changed %s", async (_name, statement) => {
		const f = await claimedFixture();
		if (statement) f.sqlite.exec(statement);
		else await f.abort();
		expect(
			await beginApprovedHomeDelegationResumeDispatch(f.db, f.dispatch),
		).toBe(false);
	});
	it("records ACK and projects the exact child once without rewriting approval", async () => {
		const f = await claimedFixture();
		const receipts = await f.db.select().from(kernelRuntimeEvents);
		expect(
			await beginApprovedHomeDelegationResumeDispatch(f.db, f.dispatch),
		).toBe(true);
		const result = await recordApprovedHomeDelegationResumeDispatch(
			f.db,
			f.record,
		);
		expect(result).toMatchObject({
			livePersisted: true,
			observationPersisted: true,
			run: {
				status: "queued",
				startedAt: f.dispatch.now,
				childRunId: "child-fixture",
				delegatedTediId: "tedi-fixture",
				childConversationId: "child-conversation",
				runtimeMetadata: { workItemId: "work-fixture" },
			},
		});
		expect(await f.db.select().from(kernelRuntimeEvents)).toEqual(receipts);
		const again = await recordApprovedHomeDelegationResumeDispatch(f.db, {
			...f.record,
			outcome: "failed",
			error: "late contradictory result",
		});
		expect(again).toMatchObject({
			livePersisted: false,
			observationPersisted: false,
		});
		expect(again.run).toEqual(result.run);
	});
	it.each([
		["canceled", "UPDATE kernel_runtime_runs SET status='canceled'"],
		["Work version", "UPDATE work_items SET version=8"],
		["durable abort", null],
		[
			"independently linked child conversation",
			"UPDATE kernel_runtime_runs SET child_conversation_id='other-conversation'",
		],
	] as const)(
		"retains actual late ACK without reviving after %s",
		async (name, statement) => {
			const f = await claimedFixture();
			await beginApprovedHomeDelegationResumeDispatch(f.db, f.dispatch);
			if (statement) f.sqlite.exec(statement);
			else await f.abort();
			const result = await recordApprovedHomeDelegationResumeDispatch(
				f.db,
				f.record,
			);
			expect(result).toMatchObject({
				livePersisted: false,
				observationPersisted: true,
				run: {
					status: name === "canceled" ? name : "requires_approval",
					startedAt: oldStartedAt,
					childRunId: null,
					childConversationId: name.startsWith("independently")
						? "other-conversation"
						: null,
					metadata: {
						keep: "untouched",
						homeDelegationResume: {
							phase: "observed",
							observation: {
								outcome: "acknowledged",
								observedChildRunId: "child-fixture",
							},
						},
					},
				},
			});
		},
	);
	it.each(["unknown", "mismatched ACK"] as const)(
		"locks %s without dropping actual response or granting custody",
		async (kind) => {
			const f = await claimedFixture();
			await beginApprovedHomeDelegationResumeDispatch(f.db, f.dispatch);
			const result = await recordApprovedHomeDelegationResumeDispatch(f.db, {
				...f.record,
				...(kind === "unknown"
					? { outcome: "unknown" as const, observedChildRunId: null }
					: { observedChildRunId: "different-child" }),
				error: "x".repeat(1200),
			});
			expect(result).toMatchObject({
				livePersisted: false,
				observationPersisted: true,
				run: {
					status: "requires_approval",
					startedAt: oldStartedAt,
					childRunId: null,
					metadata: {
						homeDelegationResume: {
							phase: "observed",
							observation: {
								outcome: "unknown",
								observedChildRunId:
									kind === "unknown" ? null : "different-child",
								error: "x".repeat(1000),
							},
						},
					},
				},
			});
			expect(
				await beginApprovedHomeDelegationResumeDispatch(f.db, f.dispatch),
			).toBe(false);
		},
	);
	it("records explicit failed delivery only while parent remains live", async () => {
		const f = await claimedFixture();
		await beginApprovedHomeDelegationResumeDispatch(f.db, f.dispatch);
		expect(
			await recordApprovedHomeDelegationResumeDispatch(f.db, {
				...f.record,
				outcome: "failed",
				observedChildRunId: null,
			}),
		).toMatchObject({
			livePersisted: true,
			observationPersisted: true,
			run: {
				status: "failed",
				completedAt: f.params.now,
				startedAt: oldStartedAt,
				childRunId: null,
			},
		});
	});
	it("accepts only one concurrent delivery observation and physical projection", async () => {
		const f = await claimedFixture();
		await beginApprovedHomeDelegationResumeDispatch(f.db, f.dispatch);
		const results = await Promise.all([
			recordApprovedHomeDelegationResumeDispatch(f.db, f.record),
			recordApprovedHomeDelegationResumeDispatch(f.db, {
				...f.record,
				outcome: "failed",
				observedChildRunId: null,
			}),
		]);
		expect(results.filter((r) => r.observationPersisted)).toHaveLength(1);
		expect(results.filter((r) => r.livePersisted)).toHaveLength(1);
	});
});

it("denies resume after a fresh reread of an in-flight normal resolution", async () => {
	const f = await fixture();
	const originalExpiresAt = "2026-11-05T09:00:00.000Z";
	f.params.expectedMetadata = {
		...f.params.expectedMetadata,
		homeDelegation: {
			...(f.params.expectedMetadata.homeDelegation as object),
			expiresAt: originalExpiresAt,
		},
	};
	await f.db
		.update(kernelRuntimeRuns)
		.set({ metadata: f.params.expectedMetadata });
	expect(
		await f.normalClaim({
			updatedAt: f.params.now,
			approvalEventId: "normal-new-event",
		}),
	).toBe(true);
	const fresh = await f.read();
	const claimFresh = (run: typeof fresh, extra = {}) =>
		claimApprovedHomeDelegationResume(f.db, {
			...f.params,
			expectedUpdatedAt: run!.updatedAt,
			expectedMetadata: run!.metadata!,
			...extra,
		});
	const markFailed = (expectedClaimId: string) =>
		markHomeDelegationResolutionAdmissionFailed(f.db, {
			organizationId: f.params.organizationId,
			runId: f.params.runId,
			expectedClaimId,
			now: f.params.now,
		});
	expect(await claimFresh(fresh)).toBeNull();
	expect(await markFailed("foreign-owner")).toBe(false);
	const [original] = await f.db.select().from(kernelRuntimeEvents);
	await f.db
		.insert(kernelRuntimeEvents)
		.values({ ...original!, id: "normal-new-event", createdAt: f.params.now });
	f.params.approvalEventId = "normal-new-event";
	f.params.approvalResolvedAt = f.params.now;
	expect(await claimFresh(fresh)).toBeNull();

	expect(await markFailed("normal-owner")).toBe(true);
	const retired = await f.read();
	expect(retired!.updatedAt).toBe(f.params.now);
	expect(await claimFresh(retired)).toBeNull();
	const events = (await f.db.select().from(kernelRuntimeEvents)).sort(
		(a, b) =>
			a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
	);
	expect(events).toHaveLength(2);
	expect(
		await claimFresh(retired, {
			approvalEventSet: { digest: "b".repeat(64), originalExpiresAt, events },
		}),
	).not.toBeNull();
});
it.each(["scoped update", "transition"] as const)(
	"preserves trusted resume proof during %s stale cancellation and late ACK",
	async (kind) => {
		const f = await claimedFixture();
		const stale = f.params.expectedMetadata;
		await beginApprovedHomeDelegationResumeDispatch(f.db, f.dispatch);
		const patch = {
			status: "canceled" as const,
			metadata: { ...stale, homeDelegationResume: { claimId: "injected" } },
		};
		if (kind === "scoped update")
			await updateKernelRuntimeRunForOrg(f.db, {
				id: f.params.runId,
				organizationId: f.params.organizationId,
				patch,
			});
		else
			expect(
				await transitionKernelRuntimeRunStatus(f.db, {
					id: f.params.runId,
					organizationId: f.params.organizationId,
					fromStatus: "requires_approval",
					patch,
				}),
			).toBe(true);
		expect(
			await recordApprovedHomeDelegationResumeDispatch(f.db, f.record),
		).toMatchObject({
			observationPersisted: true,
			livePersisted: false,
			run: {
				status: "canceled",
				metadata: {
					homeDelegationResume: {
						claimId: f.params.claimId,
						phase: "observed",
						observation: { observedChildRunId: "child-fixture" },
					},
				},
			},
		});
	},
);
it("strips caller-injected reserved claims when no trusted claim exists", async () => {
	const f = await fixture();
	await updateKernelRuntimeRunForOrg(f.db, {
		id: f.params.runId,
		organizationId: f.params.organizationId,
		patch: {
			metadata: {
				keep: "safe",
				homeDelegationResume: { claimId: "fake" },
				homeDelegationResolutionClaim: { claimId: "fake" },
			},
		},
	});
	expect((await f.read())!.metadata).toEqual({ keep: "safe" });
});

it.each([
	["other Work, same target", "other-work", "tedi-fixture", "running"],
	["other Work, same target", "other-work", "tedi-fixture", "expired"],
	["same Work, other executor", "work-fixture", "other-tedi", "running"],
] as const)(
	"refuses a historical child Attempt on %s (%s)",
	async (_label, workItemId, executorId, state) => {
		const f = await fixture();
		await f.db.insert(workAttempts).values({
			id: "historical-attempt",
			orgId: f.params.organizationId,
			workItemId,
			executorType: "tedi",
			executorId,
			runId: f.params.expectedChildRunId,
			attemptNumber: 1,
			runtimeState: state,
			startedAt: f.params.now,
			heartbeatAt: f.params.now,
			...(state === "expired"
				? { outcome: "expired" as const, finishedAt: f.params.now }
				: {}),
		});
		expect(await claimApprovedHomeDelegationResume(f.db, f.params)).toBeNull();
	},
);
it.each(["dispatch receipt", "runtime submission"] as const)(
	"refuses an indexed known child %s",
	async (kind) => {
		const f = await fixture();
		const child = {
			organizationId: f.params.organizationId,
			conversationId: "child-conversation",
			runId: f.params.expectedChildRunId,
		};
		if (kind === "dispatch receipt")
			await f.db.insert(chatDispatchIdempotency).values({
				...child,
				idempotencyKey: "child-delivery",
				tediId: f.params.targetTediId,
			});
		else
			await f.db.insert(runtimeSubmissions).values({
				...child,
				id: "child-submission",
				subjectKind: "tedi",
				subjectId: f.params.targetTediId,
				sourceKind: "home",
				status: "admitted",
			});
		expect(await claimApprovedHomeDelegationResume(f.db, f.params)).toBeNull();
	},
);
it.each(["target", "Work"] as const)(
	"refuses canonical approval %s retargeting",
	async (kind) => {
		const f = await fixture();
		await f.db.update(kernelRuntimeEvents).set({
			payload: sql`json_set(${kernelRuntimeEvents.payload}, ${kind === "target" ? "$.delegationWorkOrder.targetTediId" : "$.delegationWorkOrder.workItemId"}, 'foreign')`,
		});
		expect(await claimApprovedHomeDelegationResume(f.db, f.params)).toBeNull();
	},
);
it("projects a canonical legacy null actor without inventing attribution", async () => {
	const f = await fixture();
	await f.db.update(kernelRuntimeEvents).set({
		payload: sql`json_set(${kernelRuntimeEvents.payload}, '$.resolvedBy', null, '$.resolution', 'Original decision')`,
	});
	expect(
		(await claimApprovedHomeDelegationResume(f.db, f.params))?.metadata,
	).toMatchObject({
		homeDelegation: {
			resolvedBy: null,
			resolution: "Original decision",
			resolvedAt: f.params.approvalResolvedAt,
		},
	});
});
it("refuses partial or malformed persisted resume scope", () => {
	const scope = {
		organizationId: "org-fixture",
		runId: "run-fixture",
		conversationId: "conversation-fixture",
	};
	for (const metadata of [{ homeDelegationResume: { version: 1 } }, null])
		expect(
			parseApprovedHomeDelegationResumeScope({ ...scope, metadata }),
		).toBeNull();
});
it("keeps normal ownership during stale metadata cancellation and refuses release after abort", async () => {
	const f = await fixture();
	expect(await f.normalClaim({ updatedAt: f.params.now })).toBe(true);
	await updateKernelRuntimeRunForOrg(f.db, {
		id: f.params.runId,
		organizationId: f.params.organizationId,
		patch: { metadata: f.params.expectedMetadata },
	});
	expect((await f.read())!.metadata).toMatchObject({
		homeDelegationResolutionClaim: {
			claimId: "normal-owner",
			phase: "resolving",
		},
	});
	await f.abort();
	expect(
		await markHomeDelegationResolutionAdmissionFailed(f.db, {
			organizationId: f.params.organizationId,
			runId: f.params.runId,
			expectedClaimId: "normal-owner",
			now: f.params.now,
		}),
	).toBe(false);
});

it.each([
	["version", 2],
	["approvalEventId", "missing-event"],
	["approvalResolvedAt", "2026-11-04T08:00:00.000Z"],
	["conversationId", "foreign-conversation"],
	["workItemId", "foreign-work"],
	["scopeDigest", "foreign-scope"],
	["claimId", ""],
] as const)(
	"rejects spoofed admission_failed normal marker %s",
	async (key, value) => {
		const f = await fixture();
		const marker = {
			version: 1,
			phase: "admission_failed",
			claimId: "normal-owner",
			approvalEventId: f.params.approvalEventId,
			approvalResolvedAt: f.params.approvalResolvedAt,
			organizationId: f.params.organizationId,
			runId: f.params.runId,
			conversationId: f.params.conversationId,
			workItemId: f.params.workItemId,
			scopeDigest: f.params.scopeDigest,
			[key]: value,
		};
		const metadata = {
			...f.params.expectedMetadata,
			homeDelegationResolutionClaim: marker,
		};
		await f.db.update(kernelRuntimeRuns).set({ metadata });
		expect(
			await claimApprovedHomeDelegationResume(f.db, {
				...f.params,
				expectedMetadata: metadata,
			}),
		).toBeNull();
	},
);

it.each(["live", "canceled", "aborted"] as const)(
	"retains one actual late ACK after timeout while parent is %s",
	async (kind) => {
		const f = await claimedFixture();
		await beginApprovedHomeDelegationResumeDispatch(f.db, f.dispatch);
		const unknown = await recordApprovedHomeDelegationResumeDispatch(f.db, {
			...f.record,
			outcome: "unknown",
			observedChildRunId: null,
			now: "2026-11-04T09:06:00.000Z",
		});
		expect(unknown.run?.startedAt).toBe(oldStartedAt);
		const original = (
			unknown.run!.metadata!.homeDelegationResume as Record<string, unknown>
		).observation;
		if (kind === "canceled")
			await updateKernelRuntimeRunForOrg(f.db, {
				id: f.params.runId,
				organizationId: f.params.organizationId,
				patch: {
					status: "canceled",
					metadata: f.params.expectedMetadata,
				},
			});
		if (kind === "aborted") await f.abort();
		const late = await recordApprovedHomeDelegationResumeDispatch(f.db, {
			...f.record,
			now: "2026-11-04T09:07:00.000Z",
		});
		expect(late.observationPersisted).toBe(true);
		expect(late.livePersisted).toBe(kind === "live");
		expect(late.run).toMatchObject({
			status:
				kind === "live"
					? "queued"
					: kind === "canceled"
						? "canceled"
						: "requires_approval",
			// A live late ACK starts the child at the original dispatch time.
			startedAt: kind === "live" ? f.dispatch.now : oldStartedAt,
			childRunId: kind === "live" ? "child-fixture" : null,
			metadata: {
				homeDelegationResume: {
					observation: original,
					lateObservation: {
						outcome: "acknowledged",
						observedChildRunId: "child-fixture",
					},
				},
			},
		});
		const duplicate = await recordApprovedHomeDelegationResumeDispatch(f.db, {
			...f.record,
			now: "2026-11-04T09:08:00.000Z",
			error: "duplicate",
		});
		expect(duplicate).toMatchObject({
			livePersisted: false,
			observationPersisted: false,
			run: late.run,
		});
	},
);

it.each(["initial", "late"] as const)(
	"records one stop for canceled parent exact %s ACK without revival",
	async (kind) => {
		const f = await claimedFixture();
		await beginApprovedHomeDelegationResumeDispatch(f.db, f.dispatch);
		if (kind === "late")
			await recordApprovedHomeDelegationResumeDispatch(f.db, {
				...f.record,
				outcome: "unknown",
				observedChildRunId: null,
			});
		await updateKernelRuntimeRunForOrg(f.db, {
			id: f.params.runId,
			organizationId: f.params.organizationId,
			patch: {
				status: "canceled",
				metadata: f.params.expectedMetadata,
			},
		});
		await recordApprovedHomeDelegationResumeDispatch(f.db, f.record);
		const { stop } = f;
		const attempts = await Promise.all([
			recordApprovedHomeDelegationResumeStopOutcome(f.db, stop),
			recordApprovedHomeDelegationResumeStopOutcome(f.db, {
				...stop,
				stopAttemptId: "other-stop",
			}),
		]);
		expect(attempts.filter(Boolean)).toHaveLength(1);
		const afterAttempt = await f.read();
		const owner = (
			afterAttempt!.metadata!.homeDelegationResume as Record<string, unknown>
		).stopObservation as { attemptId: string };
		expect(
			await recordApprovedHomeDelegationResumeStopOutcome(f.db, {
				...stop,
				stopAttemptId: "foreign-stop",
				outcome: "succeeded",
			}),
		).toBe(false);
		expect(
			await recordApprovedHomeDelegationResumeStopOutcome(f.db, {
				...stop,
				stopAttemptId: owner.attemptId,
				outcome: "unknown",
				error: "x".repeat(1200),
			}),
		).toBe(true);
		const completed = await f.read();
		expect(completed).toMatchObject({
			status: "canceled",
			childRunId: null,
			metadata: {
				homeDelegationResume: {
					stopObservation: {
						attemptId: owner.attemptId,
						completion: { outcome: "unknown", error: "x".repeat(1000) },
					},
				},
			},
		});
		expect(
			await recordApprovedHomeDelegationResumeStopOutcome(f.db, {
				...stop,
				stopAttemptId: owner.attemptId,
				outcome: "succeeded",
			}),
		).toBe(false);
		expect(await f.read()).toEqual(completed);
	},
);
it("requires abort intent or canceled status before stop reservation", async () => {
	const f = await claimedFixture();
	await beginApprovedHomeDelegationResumeDispatch(f.db, f.dispatch);
	await recordApprovedHomeDelegationResumeDispatch(f.db, f.record);
	expect(
		await recordApprovedHomeDelegationResumeStopOutcome(f.db, f.stop),
	).toBe(false);
	await f.abort();
	expect(
		await recordApprovedHomeDelegationResumeStopOutcome(f.db, f.stop),
	).toBe(true);
});
it.each([
	["no ACK", null, {}],
	["mismatched ACK", "foreign", {}],
	["foreign child", "child-fixture", { expectedChildRunId: "foreign" }],
	["foreign target", "child-fixture", { targetTediId: "foreign" }],
	["foreign claim", "child-fixture", { claimId: "foreign" }],
] as const)("denies stop for %s", async (_kind, observed, override) => {
	const f = await claimedFixture();
	await beginApprovedHomeDelegationResumeDispatch(f.db, f.dispatch);
	if (observed)
		await recordApprovedHomeDelegationResumeDispatch(f.db, {
			...f.record,
			observedChildRunId: observed,
		});
	await updateKernelRuntimeRunForOrg(f.db, {
		id: f.params.runId,
		organizationId: f.params.organizationId,
		patch: { status: "canceled" },
	});
	expect(
		await recordApprovedHomeDelegationResumeStopOutcome(f.db, {
			...f.stop,
			...override,
		}),
	).toBe(false);
});

async function approvalSetFixture(count = 4) {
	const f = await fixture();
	const original = (await f.db.select().from(kernelRuntimeEvents))[0]!;
	const expiresAt = "2026-11-05T09:00:00.000Z";
	f.params.expectedMetadata = {
		...f.params.expectedMetadata,
		homeDelegation: {
			...(f.params.expectedMetadata.homeDelegation as object),
			expiresAt,
		},
	};
	await f.db.delete(kernelRuntimeEvents);
	const events = Array.from({ length: count }, (_, i) => ({
		...original,
		id: `approval-${i}`,
		createdAt: `2026-11-04T09:00:0${i}.000Z`,
		delegatedTediId: f.params.targetTediId,
		payload: { ...original.payload!, resolvedBy: null, resolution: null },
		runtimeMetadata: {
			source: "kernelRuntime.respondApproval",
			dispatch: "home-delegation-approved",
		},
	}));
	for (const event of events)
		await f.db.insert(kernelRuntimeEvents).values(event);
	const latest = events.at(-1)!;
	f.params.approvalEventId = latest.id;
	f.params.approvalResolvedAt = latest.createdAt;
	f.params.expectedUpdatedAt = latest.createdAt;
	f.params.expectedLatestEventAt = latest.createdAt;
	f.params.approvalEventSet = {
		digest: "b".repeat(64),
		originalExpiresAt: expiresAt,
		events,
	};
	await f.db.update(kernelRuntimeRuns).set({
		metadata: f.params.expectedMetadata,
		updatedAt: latest.createdAt,
		latestEventAt: latest.createdAt,
	});
	return f;
}

describe("complete historical approval event set", () => {
	it.each([2, 8])(
		"freezes %i full receipts, null actors and the original hold through one started child",
		async (count) => {
			const f = await approvalSetFixture(count);
			const before = await f.db.select().from(kernelRuntimeEvents);
			const proof = f.params.approvalEventSet!;
			const claimed = await claimApprovedHomeDelegationResume(f.db, f.params);
			expect(claimed?.metadata?.homeDelegation).toMatchObject({
				resolvedBy: null,
			});
			const scope = parseApprovedHomeDelegationResumeScope({
				...f.params,
				metadata: claimed!.metadata,
			});
			expect(scope).toMatchObject({
				approvalEventSet: proof,
				scopeDigest: f.params.scopeDigest,
			});
			expect(
				await beginApprovedHomeDelegationResumeDispatch(f.db, {
					...scope!,
					now: f.params.now,
				}),
			).toBe(true);
			const result = await recordApprovedHomeDelegationResumeDispatch(f.db, {
				...f.params,
				outcome: "acknowledged",
				observedChildRunId: f.params.expectedChildRunId,
				now: "2026-11-04T09:08:00.000Z",
			});
			expect(result.livePersisted).toBe(true);
			expect(result.run).toMatchObject({
				startedAt: f.params.now,
				metadata: {
					homeDelegation: { expiresAt: proof.originalExpiresAt },
					homeDelegationResume: { approvalEventSet: proof },
				},
			});
			expect(await f.db.select().from(kernelRuntimeEvents)).toEqual(before);
		},
	);

	// Claim and send share one history guard: every column at claim, a sample at send.
	const mutations = Object.entries({
		"appended approval":
			"INSERT INTO kernel_runtime_events (id,organization_id,conversation_id,run_id,kind,created_at,payload) SELECT 'new-approval',organization_id,conversation_id,run_id,kind,created_at,payload FROM kernel_runtime_events LIMIT 1",
		"deleted receipt":
			"DELETE FROM kernel_runtime_events WHERE id='approval-0'",
		"changed payload":
			"UPDATE kernel_runtime_events SET payload=json_set(payload,'$.resolution','changed') WHERE id='approval-0'",
		"changed producer":
			"UPDATE kernel_runtime_events SET runtime_metadata=json_set(runtime_metadata,'$.source','different') WHERE id='approval-0'",
		"changed receipt time":
			"UPDATE kernel_runtime_events SET created_at='2026-11-04T09:00:01.000Z' WHERE id='approval-0'",
		"changed target":
			"UPDATE kernel_runtime_events SET delegated_tedi_id='different' WHERE id='approval-0'",
		"changed backend":
			"UPDATE kernel_runtime_events SET runtime_backend='cloudflare' WHERE id='approval-0'",
		"changed nullable trace":
			"UPDATE kernel_runtime_events SET trace_id='new-trace' WHERE id='approval-0'",
		"changed conversation":
			"UPDATE kernel_runtime_events SET conversation_id='different' WHERE id='approval-0'",
		"changed hold":
			"UPDATE kernel_runtime_runs SET metadata=json_set(metadata,'$.homeDelegation.expiresAt','2026-11-06T09:00:00.000Z')",
	});
	it.each(mutations)("refuses %s between read and claim", async (_, sql) => {
		const f = await approvalSetFixture();
		f.sqlite.exec(sql);
		expect(await claimApprovedHomeDelegationResume(f.db, f.params)).toBeNull();
	});
	it.each(
		mutations.filter(([name]) =>
			[
				"appended approval",
				"deleted receipt",
				"changed nullable trace",
				"changed hold",
			].includes(name),
		),
	)("refuses %s between claim and send", async (_, sql) => {
		const f = await approvalSetFixture();
		expect(
			await claimApprovedHomeDelegationResume(f.db, f.params),
		).not.toBeNull();
		f.sqlite.exec(sql);
		expect(
			await beginApprovedHomeDelegationResumeDispatch(f.db, f.params),
		).toBe(false);
		expect((await f.read())?.metadata?.homeDelegationResume).toMatchObject({
			phase: "claimed",
		});
	});
	it("refuses expiry crossing between claim and send", async () => {
		const f = await approvalSetFixture();
		expect(
			await claimApprovedHomeDelegationResume(f.db, f.params),
		).not.toBeNull();
		expect(
			await beginApprovedHomeDelegationResumeDispatch(f.db, {
				...f.params,
				now: f.params.approvalEventSet!.originalExpiresAt,
			}),
		).toBe(false);
	});
	it("refuses an already expired original hold even when the snapshot is unchanged", async () => {
		const f = await approvalSetFixture();
		expect(
			await claimApprovedHomeDelegationResume(f.db, {
				...f.params,
				now: f.params.approvalEventSet!.originalExpiresAt,
			}),
		).toBeNull();
	});
	it.each(["missing", "digest", "anchor"])(
		"refuses %s set proof at the send boundary",
		async (kind) => {
			const f = await approvalSetFixture();
			expect(
				await claimApprovedHomeDelegationResume(f.db, f.params),
			).not.toBeNull();
			const proof = structuredClone(f.params.approvalEventSet!);
			if (kind === "digest") proof.digest = "c".repeat(64);
			if (kind === "anchor") proof.events.pop();
			expect(
				await beginApprovedHomeDelegationResumeDispatch(f.db, {
					...f.params,
					approvalEventSet: kind === "missing" ? undefined : proof,
				}),
			).toBe(false);
		},
	);
	it.each([
		"one",
		"nine",
		"duplicate",
		"reversed",
		"missing nullable field",
		"snapshot payload",
		"latest anchor",
	])("refuses %s proof before claim", async (kind) => {
		const f = await approvalSetFixture();
		const proof = f.params.approvalEventSet!;
		if (kind === "one") proof.events = proof.events.slice(-1);
		if (kind === "nine")
			proof.events = Array.from({ length: 9 }, (_, i) => ({
				...proof.events[0]!,
				id: `receipt-${i}`,
			}));
		if (kind === "duplicate") proof.events[0] = proof.events[1]!;
		if (kind === "reversed") proof.events.reverse();
		if (kind === "missing nullable field")
			Reflect.deleteProperty(proof.events[0]!, "traceId");
		if (kind === "snapshot payload")
			proof.events[0]!.payload = {
				...proof.events[0]!.payload,
				resolution: "forged",
			};
		if (kind === "latest anchor")
			f.params.approvalEventId = proof.events[0]!.id;
		expect(await claimApprovedHomeDelegationResume(f.db, f.params)).toBeNull();
	});
	it("compares the original expiry as an instant rather than local clock text", async () => {
		const f = await approvalSetFixture();
		const expiry = "2026-11-04T09:06:00.000+02:00";
		f.params.approvalEventSet!.originalExpiresAt = expiry;
		(
			f.params.expectedMetadata.homeDelegation as Record<string, unknown>
		).expiresAt = expiry;
		await f.db
			.update(kernelRuntimeRuns)
			.set({ metadata: f.params.expectedMetadata });
		expect(await claimApprovedHomeDelegationResume(f.db, f.params)).toBeNull();
	});
});

it.each(["claim", "send"])(
	"refuses an approval appended before the unique-mode %s boundary",
	async (boundary) => {
		const f = await fixture();
		const [snapshot] = await f.db.select().from(kernelRuntimeEvents);
		const append = () =>
			f.db.insert(kernelRuntimeEvents).values({
				...snapshot!,
				id: "second-approval",
				createdAt: "2026-11-04T09:01:00.000Z",
			});
		if (boundary === "claim") {
			await append();
			expect(
				await claimApprovedHomeDelegationResume(f.db, f.params),
			).toBeNull();
			return;
		}
		expect(
			await claimApprovedHomeDelegationResume(f.db, f.params),
		).not.toBeNull();
		await append();
		expect(
			await beginApprovedHomeDelegationResumeDispatch(f.db, f.params),
		).toBe(false);
	},
);

it.each([
	["missing", undefined],
	["null", null],
	["numeric", 1],
	["invalid", "not-a-time"],
	["noncanonical", "2026-11-04 09:05:00"],
	["invalid calendar", "2026-11-31T09:05:00.000Z"],
	["before claim", "2026-11-04T09:04:00.000Z"],
	["after observation", "2026-11-04T09:06:00.000Z"],
	// The claim timestamp moved earlier, but dispatch still predates approval.
	["before approval", "2026-11-04T08:59:00.000Z", "2026-11-04T08:00:00.000Z"],
] as const)(
	"retains ACK without projecting an invalid %s dispatch timestamp",
	async (_label, dispatchStartedAt, claimedAt?: string) => {
		const f = await claimedFixture();
		await beginApprovedHomeDelegationResumeDispatch(f.db, f.dispatch);
		const patch = (key: string, value: unknown) =>
			value === undefined
				? f.sqlite
						.prepare(
							"UPDATE kernel_runtime_runs SET metadata=json_remove(metadata,?)",
						)
						.run(`$.homeDelegationResume.${key}`)
				: f.sqlite
						.prepare(
							"UPDATE kernel_runtime_runs SET metadata=json_set(metadata,?,json(?))",
						)
						.run(`$.homeDelegationResume.${key}`, JSON.stringify(value));
		patch("dispatchStartedAt", dispatchStartedAt);
		if (claimedAt) patch("claimedAt", claimedAt);
		const result = await recordApprovedHomeDelegationResumeDispatch(
			f.db,
			f.record,
		);
		expect(result.observationPersisted).toBe(true);
		expect(result.livePersisted).toBe(false);
		expect(result.run?.startedAt).toBe(oldStartedAt);
		expect(result.run?.childRunId).toBeNull();
	},
);
