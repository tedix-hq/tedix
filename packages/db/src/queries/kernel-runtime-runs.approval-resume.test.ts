import { sql } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { kernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { kernelRuntimeEvents } from "../schema/runtime-event-ledgers";
import { chatDispatchIdempotency } from "../schema/chat-dispatch-idempotency";
import { workAttempts } from "../schema/work-attempts";
import { workItems } from "../schema/work-items";
import { runtimeSubmissions } from "../schema/runtime-submissions";
import { createMigratedPostgres } from "../test/test-postgres";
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
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES
			('org-fixture','Fixture','fixture'), ('other-org','Other','other');
		INSERT INTO tedis (id,organization_id,name,slug,status) VALUES
			('tedi-fixture','org-fixture','Target','target','active'),
			('other-tedi','org-fixture','Other executor','other','active'),
			('tedi','org-fixture','Already delegated','delegated','active');
	`);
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
			delegationResolutionClaimId: "normal-owner",
			delegationApprovalEventId:
				input.approvalEventId ?? params.approvalEventId,
			delegationApprovalResolvedAt: input.approvalEventId
				? input.updatedAt
				: params.approvalResolvedAt,
		});
	return { db, params, read, engine, abort, normalClaim };
}

describe("recorded Home approval resume claim", () => {
	it("claims the exact run and preserves original receipt, actor, scope and Work binding", async () => {
		const f = await fixture();
		const [beforeReceipt] = await f.db.select().from(kernelRuntimeEvents);
		const run = await claimApprovedHomeDelegationResume(f.db, f.params);
		expect(run).toMatchObject({
			status: "requires_approval",
			runtimeMetadata: { workItemId: f.params.workItemId },
			metadata: {
				keep: "untouched",
				homeDelegation: {
					resolvedBy: { type: "user", id: "original-human" },
				},
				delegationWorkOrder: {
					targetTediId: "tedi-fixture",
					objective: "Original bounded task",
				},
			},
		});
		expect(await f.db.select().from(kernelRuntimeEvents)).toEqual([
			beforeReceipt,
		]);
	});
	it("lets one concurrent claimant win and rejects either resolver after a reread", async () => {
		const f = await fixture();
		const results = await Promise.all([
			claimApprovedHomeDelegationResume(f.db, f.params),
			claimApprovedHomeDelegationResume(f.db, {
				...f.params,
				claimId: "other-claim",
			}),
		]);
		expect(results.filter(Boolean)).toHaveLength(1);
		const current = (await f.read())!;
		expect(
			await claimApprovedHomeDelegationResume(f.db, {
				...f.params,
				claimId: "retry",
				expectedUpdatedAt: current.updatedAt,
				expectedMetadata: current.metadata!,
			}),
		).toBeNull();
		expect(await f.normalClaim({ expectedUpdatedAt: current.updatedAt })).toBe(
			false,
		);
	});
	it.each(
		Object.entries({
			"run metadata": `UPDATE kernel_runtime_runs SET metadata=jsonb_set(metadata,'{keep}','"changed"')`,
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
			"receipt rejection": `UPDATE kernel_runtime_events SET payload=jsonb_set(payload,'{status}','"rejected"')`,
			"receipt timestamp":
				"UPDATE kernel_runtime_events SET created_at='2026-11-04T09:01:00.000Z'",
			"selected binding": `UPDATE kernel_runtime_runs SET runtime_metadata=jsonb_set(runtime_metadata,'{workItemId}','"other-work"')`,
			"durable abort before status change": null,
		}),
	)("refuses a raced %s without rewriting the run", async (_name, mutation) => {
		const f = await fixture();
		if (mutation) await f.engine.exec(mutation);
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
			metadata:
				path === "redriveInput.runtimeMetadata.workItemId"
					? {
							...f.params.expectedMetadata,
							redriveInput: { runtimeMetadata: { workItemId: "other-work" } },
						}
					: sql`jsonb_set(${kernelRuntimeRuns.metadata}, '{homeDelegation,workOrder,workItemId}', '"other-work"')`,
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
	it("makes normal and resumed resolution mutually exclusive under concurrent calls", async () => {
		const f = await fixture();
		const [resume, normal] = await Promise.all([
			claimApprovedHomeDelegationResume(f.db, f.params),
			f.normalClaim(),
		]);
		expect(Number(!!resume) + Number(normal)).toBe(1);
	});
});

type Delivery = Parameters<
	typeof recordApprovedHomeDelegationResumeDispatch
>[1];

async function claimedFixture(f?: Awaited<ReturnType<typeof fixture>>) {
	const seeded = f ?? (await fixture());
	const { db, params } = seeded;
	const claimed = await claimApprovedHomeDelegationResume(db, params);
	expect(claimed).not.toBeNull();
	const begin = (overrides: Partial<typeof params> = {}) =>
		beginApprovedHomeDelegationResumeDispatch(db, { ...params, ...overrides });
	const record = (overrides: Partial<Delivery> = {}) =>
		recordApprovedHomeDelegationResumeDispatch(db, {
			...params,
			outcome: "acknowledged",
			observedChildRunId: params.expectedChildRunId,
			childConversationId: "child-conversation",
			...overrides,
		});
	const stop = (
		overrides: Partial<
			Parameters<typeof recordApprovedHomeDelegationResumeStopOutcome>[1]
		> = {},
	) =>
		recordApprovedHomeDelegationResumeStopOutcome(db, {
			...params,
			stopAttemptId: "stop-fixture",
			outcome: "attempted",
			...overrides,
		});
	return { ...seeded, claimed: claimed!, begin, record, stop };
}

async function dispatchingFixture() {
	const f = await claimedFixture();
	expect(await f.begin()).toBe(true);
	return f;
}

describe("recorded Home approval dispatch fence", () => {
	it("reserves only one actual concurrent send", async () => {
		const f = await claimedFixture();
		const results = await Promise.all([f.begin(), f.begin()]);
		expect(results.filter(Boolean)).toHaveLength(1);
	});
	it.each(
		Object.entries({
			cancel: "UPDATE kernel_runtime_runs SET status='canceled'",
			"Work version": "UPDATE work_items SET version=8",
			"Work specification":
				"UPDATE work_items SET admission_spec_revision='changed'",
			claim: `UPDATE kernel_runtime_runs SET metadata=jsonb_set(metadata,'{homeDelegationResume,claimId}','"foreign"')`,
			target: `UPDATE kernel_runtime_runs SET metadata=jsonb_set(metadata,'{homeDelegation,workOrder,targetTediId}','"foreign"')`,
			abort: null,
		}),
	)("denies send after changed %s", async (_name, statement) => {
		const f = await claimedFixture();
		if (statement) await f.engine.exec(statement);
		else await f.abort();
		expect(await f.begin()).toBe(false);
	});
	it("records ACK and projects the exact child within its organization", async () => {
		const f = await dispatchingFixture();
		expect(await f.record({ organizationId: "other-org" })).toEqual({
			livePersisted: false,
			observationPersisted: false,
			run: null,
		});
		const result = await f.record();
		expect(result).toMatchObject({
			livePersisted: true,
			observationPersisted: true,
			run: {
				status: "queued",
				startedAt: f.params.now,
				childRunId: "child-fixture",
				delegatedTediId: "tedi-fixture",
				childConversationId: "child-conversation",
			},
		});
	});
	it.each([
		["Work version", "UPDATE work_items SET version=8"],
		["durable abort", null],
		[
			"independently linked child conversation",
			"UPDATE kernel_runtime_runs SET child_conversation_id='other-conversation'",
		],
	] as const)(
		"retains actual late ACK without reviving after %s",
		async (name, statement) => {
			const f = await dispatchingFixture();
			if (statement) await f.engine.exec(statement);
			else await f.abort();
			const result = await f.record();
			expect(result).toMatchObject({
				livePersisted: false,
				observationPersisted: true,
				run: {
					status: "requires_approval",
					startedAt: oldStartedAt,
					childRunId: null,
					childConversationId: name.startsWith("independently")
						? "other-conversation"
						: null,
					metadata: {
						homeDelegationResume: {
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
	it("retains a mismatched ACK without granting custody or reopening send", async () => {
		const f = await dispatchingFixture();
		expect(
			await f.record({ observedChildRunId: "different-child" }),
		).toMatchObject({
			livePersisted: false,
			observationPersisted: true,
			run: {
				status: "requires_approval",
				startedAt: oldStartedAt,
				childRunId: null,
				metadata: {
					homeDelegationResume: {
						observation: {
							outcome: "unknown",
							observedChildRunId: "different-child",
						},
					},
				},
			},
		});
		expect(await f.begin()).toBe(false);
	});
	it("records explicit failed delivery for a live parent", async () => {
		const f = await dispatchingFixture();
		expect(
			await f.record({ outcome: "failed", observedChildRunId: null }),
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
		const f = await dispatchingFixture();
		const results = await Promise.all([
			f.record(),
			f.record({ outcome: "failed", observedChildRunId: null }),
		]);
		expect(results).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					observationPersisted: true,
					livePersisted: true,
				}),
				expect.objectContaining({
					observationPersisted: false,
					livePersisted: false,
				}),
			]),
		);
		expect(results[0].run).toEqual(results[1].run);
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
	const [original] = await f.db.select().from(kernelRuntimeEvents);
	await f.db
		.insert(kernelRuntimeEvents)
		.values({ ...original!, id: "normal-new-event", createdAt: f.params.now });
	f.params.approvalEventId = "normal-new-event";
	f.params.approvalResolvedAt = f.params.now;
	expect(await markFailed("foreign-owner")).toBe(false);
	expect(await markFailed("normal-owner")).toBe(true);
	const retired = await f.read();
	expect(await claimFresh(retired)).toBeNull();
	const events = (await f.db.select().from(kernelRuntimeEvents)).sort(
		(a, b) =>
			a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
	);
	expect(
		await claimFresh(retired, {
			approvalEventSet: { digest: "b".repeat(64), originalExpiresAt, events },
		}),
	).not.toBeNull();
});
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
	["other Work, same target", "other-work", "tedi-fixture", "expired"],
	["same Work, other executor", "work-fixture", "other-tedi", "running"],
] as const)(
	"refuses a historical child Attempt on %s (%s)",
	async (_label, workItemId, executorId, state) => {
		const f = await fixture();
		if (workItemId !== f.params.workItemId) {
			await f.db.insert(workItems).values({
				id: workItemId,
				orgId: f.params.organizationId,
				title: "Other Work",
				disposition: "accepted",
				version: 7,
				admissionSpecRevision: f.params.admissionSpecRevision,
				createdAt: oldStartedAt,
			});
		}
		const expiresAt = "2026-11-04T10:00:00.000Z";
		await f.engine.query(
			`INSERT INTO work_admissions
				(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
			VALUES ('historical-admission',$1,$2,7,$3,'tedi',$4,'admitted',$5,$6,$5)`,
			[
				f.params.organizationId,
				workItemId,
				f.params.admissionSpecRevision,
				executorId,
				f.params.now,
				expiresAt,
			],
		);
		await f.db.insert(workAttempts).values({
			id: "historical-attempt",
			admissionId: "historical-admission",
			orgId: f.params.organizationId,
			workItemId,
			executorType: "tedi",
			executorId,
			runId: f.params.expectedChildRunId,
			attemptNumber: 1,
			runtimeState: state,
			startedAt: f.params.now,
			heartbeatAt: f.params.now,
			expiresAt,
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
			payload: sql`jsonb_set(${kernelRuntimeEvents.payload}, ${kind === "target" ? "{delegationWorkOrder,targetTediId}" : "{delegationWorkOrder,workItemId}"}::text[], '"foreign"')`,
		});
		expect(await claimApprovedHomeDelegationResume(f.db, f.params)).toBeNull();
	},
);
it("projects a canonical legacy null actor without inventing attribution", async () => {
	const f = await fixture();
	await f.db.update(kernelRuntimeEvents).set({
		payload: sql`${kernelRuntimeEvents.payload} || '{"resolvedBy":null,"resolution":"Original decision"}'::jsonb`,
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
it("keeps normal ownership during a stale metadata write and refuses release after abort", async () => {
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
	["approvalResolvedAt", "2026-11-04T08:00:00.000Z"],
	["conversationId", "foreign-conversation"],
	["workItemId", "foreign-work"],
	["scopeDigest", "foreign-scope"],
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

it.each(["live", "canceled"] as const)(
	"retains one actual late ACK after timeout while parent is %s",
	async (kind) => {
		const f = await dispatchingFixture();
		const unknown = await f.record({
			outcome: "unknown",
			observedChildRunId: null,
			now: "2026-11-04T09:06:00.000Z",
		});
		expect(await f.begin()).toBe(false);
		const original = (
			unknown.run!.metadata!.homeDelegationResume as Record<string, unknown>
		).observation;
		if (kind === "canceled")
			expect(
				await transitionKernelRuntimeRunStatus(f.db, {
					id: f.params.runId,
					organizationId: f.params.organizationId,
					fromStatus: "requires_approval",
					patch: {
						status: "canceled",
						metadata: {
							...f.params.expectedMetadata,
							homeDelegationResume: { claimId: "injected" },
						},
					},
				}),
			).toBe(true);
		const late = await f.record({ now: "2026-11-04T09:07:00.000Z" });
		expect(late.observationPersisted).toBe(true);
		expect(late.livePersisted).toBe(kind === "live");
		expect(late.run).toMatchObject({
			status: kind === "live" ? "queued" : "canceled",
			// A live late ACK starts the child at the original dispatch time.
			startedAt: kind === "live" ? f.params.now : oldStartedAt,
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
		const duplicate = await f.record({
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

it("records one stop for a canceled parent's late ACK without revival", async () => {
	const f = await dispatchingFixture();
	await f.record({ outcome: "unknown", observedChildRunId: null });
	await updateKernelRuntimeRunForOrg(f.db, {
		id: f.params.runId,
		organizationId: f.params.organizationId,
		patch: {
			status: "canceled",
			metadata: f.params.expectedMetadata,
		},
	});
	await f.record();
	const [first, second] = await Promise.all([
		f.stop({ stopAttemptId: "first-stop" }),
		f.stop({ stopAttemptId: "second-stop" }),
	]);
	expect(first).not.toBe(second);
	const stopAttemptId = first ? "first-stop" : "second-stop";
	expect(
		await f.stop({
			stopAttemptId: "foreign-stop",
			outcome: "succeeded",
		}),
	).toBe(false);
	expect(
		await f.stop({
			stopAttemptId,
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
					attemptId: stopAttemptId,
					completion: { outcome: "unknown", error: "x".repeat(1000) },
				},
			},
		},
	});
	expect(await f.stop({ stopAttemptId, outcome: "succeeded" })).toBe(false);
	expect(await f.read()).toEqual(completed);
});
it("requires abort intent or canceled status before stop reservation", async () => {
	const f = await dispatchingFixture();
	await f.record();
	expect(await f.stop()).toBe(false);
	await f.abort();
	expect(await f.stop()).toBe(true);
});
it.each([
	["no ACK", null, {}],
	["mismatched ACK", "foreign", {}],
	["foreign child", "child-fixture", { expectedChildRunId: "foreign" }],
	["foreign target", "child-fixture", { targetTediId: "foreign" }],
	["foreign claim", "child-fixture", { claimId: "foreign" }],
] as const)("denies stop for %s", async (_kind, observed, override) => {
	const f = await dispatchingFixture();
	if (observed) await f.record({ observedChildRunId: observed });
	await updateKernelRuntimeRunForOrg(f.db, {
		id: f.params.runId,
		organizationId: f.params.organizationId,
		patch: { status: "canceled" },
	});
	expect(await f.stop(override)).toBe(false);
});

async function approvalSetFixture(expiresAt = "2026-11-05T09:00:00.000Z") {
	const f = await fixture();
	const original = (await f.db.select().from(kernelRuntimeEvents))[0]!;
	f.params.expectedMetadata = {
		...f.params.expectedMetadata,
		homeDelegation: {
			...(f.params.expectedMetadata.homeDelegation as object),
			expiresAt,
		},
	};
	await f.db.delete(kernelRuntimeEvents);
	const events = Array.from({ length: 8 }, (_, i) => ({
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
	it("carries eight full receipts and the original hold through dispatch", async () => {
		const f = await claimedFixture(await approvalSetFixture());
		const proof = f.params.approvalEventSet!;
		const scope = parseApprovedHomeDelegationResumeScope({
			...f.params,
			metadata: f.claimed.metadata,
		});
		expect(
			await beginApprovedHomeDelegationResumeDispatch(f.db, {
				...scope!,
				now: f.params.now,
			}),
		).toBe(true);
		expect(await f.record()).toMatchObject({
			livePersisted: true,
			run: {
				metadata: {
					homeDelegation: { expiresAt: proof.originalExpiresAt },
					homeDelegationResume: { approvalEventSet: proof },
				},
			},
		});
		expect(
			await f.db
				.select()
				.from(kernelRuntimeEvents)
				.orderBy(kernelRuntimeEvents.createdAt),
		).toEqual(proof.events);
	});

	it.each(
		Object.entries({
			"appended approval":
				"INSERT INTO kernel_runtime_events (id,organization_id,conversation_id,run_id,kind,created_at,payload) SELECT 'new-approval',organization_id,conversation_id,run_id,kind,created_at,payload FROM kernel_runtime_events LIMIT 1",
			"changed payload": `UPDATE kernel_runtime_events SET payload=jsonb_set(payload,'{resolution}','"changed"') WHERE id='approval-0'`,
			"changed producer": `UPDATE kernel_runtime_events SET runtime_metadata=jsonb_set(runtime_metadata,'{source}','"different"') WHERE id='approval-0'`,
			"changed nullable trace":
				"UPDATE kernel_runtime_events SET trace_id='new-trace' WHERE id='approval-0'",
		}),
	)("refuses %s between read and claim", async (_, statement) => {
		const f = await approvalSetFixture();
		await f.engine.exec(statement);
		expect(await claimApprovedHomeDelegationResume(f.db, f.params)).toBeNull();
	});
	it.each([
		[
			"deleted receipt",
			"DELETE FROM kernel_runtime_events WHERE id='approval-0'",
		],
		[
			"changed hold",
			`UPDATE kernel_runtime_runs SET metadata=jsonb_set(metadata,'{homeDelegation,expiresAt}','"2026-11-06T09:00:00.000Z"')`,
		],
	])("refuses %s between claim and send", async (_, statement) => {
		const f = await claimedFixture(await approvalSetFixture());
		await f.engine.exec(statement);
		expect(await f.begin()).toBe(false);
	});
	it("refuses expiry crossing between claim and send", async () => {
		const f = await claimedFixture(await approvalSetFixture());
		expect(
			await f.begin({ now: f.params.approvalEventSet!.originalExpiresAt }),
		).toBe(false);
	});
	it("refuses a different proof digest even when all receipts match", async () => {
		const f = await claimedFixture(await approvalSetFixture());
		const approvalEventSet = {
			...f.params.approvalEventSet!,
			digest: "c".repeat(64),
		};
		expect(await f.begin({ approvalEventSet })).toBe(false);
	});
	it("requires the newest approval to anchor the full proof", async () => {
		const f = await approvalSetFixture();
		const [older] = f.params.approvalEventSet!.events;
		expect(
			await claimApprovedHomeDelegationResume(f.db, {
				...f.params,
				approvalEventId: older!.id,
				approvalResolvedAt: older!.createdAt,
			}),
		).toBeNull();
	});
	it("compares the original expiry as an instant rather than local clock text", async () => {
		const f = await approvalSetFixture("2026-11-04T09:06:00.000+02:00");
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
		const claimed = await claimedFixture(f);
		await append();
		expect(await claimed.begin()).toBe(false);
	},
);

it.each([
	["missing", undefined],
	["numeric", 1],
	["noncanonical", "2026-11-04 09:05:00"],
	["invalid calendar", "2026-11-31T09:05:00.000Z"],
	["before claim", "2026-11-04T09:04:00.000Z"],
	["after observation", "2026-11-04T09:06:00.000Z"],
	// The claim timestamp moved earlier, but dispatch still predates approval.
	["before approval", "2026-11-04T08:59:00.000Z", "2026-11-04T08:00:00.000Z"],
] as const)(
	"retains ACK without projecting an invalid %s dispatch timestamp",
	async (_label, dispatchStartedAt, claimedAt?: string) => {
		const f = await dispatchingFixture();
		const patch = (key: string, value: unknown) =>
			value === undefined
				? f.engine.query(
						"UPDATE kernel_runtime_runs SET metadata=metadata #- $1::text[]",
						[["homeDelegationResume", key]],
					)
				: f.engine.query(
						"UPDATE kernel_runtime_runs SET metadata=jsonb_set(metadata,$1::text[],$2::jsonb -> 'value')",
						[["homeDelegationResume", key], { value }],
					);
		await patch("dispatchStartedAt", dispatchStartedAt);
		if (claimedAt) await patch("claimedAt", claimedAt);
		expect(await f.record()).toMatchObject({
			observationPersisted: true,
			livePersisted: false,
			run: { startedAt: oldStartedAt, childRunId: null },
		});
	},
);
