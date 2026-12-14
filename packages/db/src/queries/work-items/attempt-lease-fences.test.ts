import { eq, sql } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { describe, expect, it, vi } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { organizationMembers } from "../../schema/organization-members";
import { organizations } from "../../schema/organizations";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import {
	workAttempts,
	workEvents,
	workItems,
	workAttemptMessages,
	workEvidence,
	workItemComments,
	workItemRelations,
} from "../../schema/work-items";
import { projects } from "../../schema/projects";
import {
	workAdmissions,
	workBudgetReservations,
	workResourceReservations,
	workInteractions,
	workInteractionResponses,
} from "../../schema/work-factory";
import { addWorkItemComment } from "./comments";
import { evaluateAndRecordWorkAdmission } from "./admission-record";
import {
	hasWorkAttemptReadGrant,
	replaceWorkAdmissionSpecification,
} from "./admission-specifications";
import {
	heartbeatWorkItemAttempt,
	settleWorkItemAttempt,
	startWorkItemAttempt,
} from "./attempts";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import {
	findTimedOutAttempt,
	sweepElapsedWorkAttempts,
} from "@tedix/db/queries/work-items/attempt-expiry";
import { completeWorkItem } from "./crud";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-reads";
import { landedAndUnverified } from "./dependency-readiness";
import { listLiveWorkDeployments } from "./events";
import { grantLaneAttempt } from "./lane-attempt-grants";
import { readWorkItemReadiness } from "./readiness";
import { respondToWorkInteraction } from "./interactions";
import { submitWorkItemEvidence } from "./evidence";
import {
	getWorkRunBlockWait,
	listOpenWorkDeployBlockCommits,
	reconcileUnassignedRunQuestions,
	releaseWorkDeployBlocks,
	rerouteOwnerRunQuestions,
} from "./run-block";
import {
	completeLandedWork,
	completeWorkWaitingOnUnrequiredChecks,
	openProductionVerificationPass,
} from "./production-verification";
import {
	blockingWorkItem,
	decideEscalatedWorkReview,
	isReviewExcludedSession,
	recordOverdueWorkReviews,
	sendBackWorkHandIn,
	workReviewWaitDetail,
} from "./hand-in";
import { changePendingWorkReviewPolicy } from "@tedix/db/queries/work-items/work-review-policy";
import { shareOwnerEvidenceWithParkedChecks } from "@tedix/db/queries/work-items/check-statements";
import { completeCheckedWork } from "@tedix/db/queries/work-items/landed-work-close";
import {
	appendWorkAttemptSteps,
	listWorkAttemptSteps,
	sendWorkAttemptMessage,
} from "./attempt-steps";

const start = "2026-10-01T00:00:00.000Z";
const expiry = "2026-10-01T00:05:00.000Z";
const caller = {
	orgId: "org",
	workItemId: "work",
	attemptId: "attempt",
	executor: { type: "external_agent" as const, id: "agent" },
	sessionId: "session",
	externalSessionKey: "codex:session",
};
function verdictMetadata(result: Record<string, JsonValue>) {
	return {
		laneResult: { outcome: "review_verdict", ...result },
	} as Record<string, JsonValue>;
}
async function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// The seeded lease and its reservations are history; the fences they meet
	// afterwards are under test.
	sqlite.exec(`DROP TRIGGER work_attempt_admission_insert_guard;
		DROP TRIGGER work_resource_reservation_insert_guard;
		DROP TRIGGER work_budget_reservation_insert_guard;
		INSERT INTO external_agent_principals (id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES ('agent','org','agent','Agent','active','api_key','key','user','person');
		INSERT INTO external_agent_sessions (id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,status,started_at,last_seen_at) VALUES ('session','org','agent','codex:session','codex','1','openai','m','1','attested','active','${start}','${start}'),
			('other-session','org','agent','codex:other','codex','1','openai','m','1','attested','active','${start}','${start}');`);
	const db = createDbQueryClient(createD1Facade(sqlite));
	await db.insert(organizationMembers).values({
		id: "member",
		organizationId: "org",
		userId: "owner",
		descopeUserId: "owner",
		email: "owner@example.test",
		role: "owner",
		status: "active",
	});
	await db.insert(organizations).values({
		id: "org",
		slug: "org",
		name: "Example",
	});
	// The area's owners ask for a check on everything handed in under it.
	await db.insert(projects).values({
		id: "area",
		orgId: "org",
		key: "AREA",
		name: "Billing",
		metadata: { reviewRule: { alwaysCheck: true, reason: "Changes invoices" } },
		createdAt: start,
	});
	await db.insert(workItems).values({
		id: "work",
		orgId: "org",
		projectId: "area",
		title: "Lease fixture",
		disposition: "accepted",
		reviewPolicy: "none",
		admissionSpecRevision: "original",
		createdAt: start,
	});
	await db.insert(workAdmissions).values({
		id: "admission",
		orgId: "org",
		workItemId: "work",
		workItemVersion: 1,
		admissionSpecRevision: "original",
		executorType: "external_agent",
		executorId: "agent",
		executorSessionId: "session",
		externalSessionKey: "codex:session",
		decision: "admitted",
		decidedAt: start,
		createdAt: start,
		expiresAt: expiry,
	});
	await db.insert(workAttempts).values({
		id: "attempt",
		orgId: "org",
		workItemId: "work",
		admissionId: "admission",
		executorType: "external_agent",
		executorId: "agent",
		executorSessionId: "session",
		externalSessionKey: "codex:session",
		runtimeState: "running",
		attemptNumber: 1,
		startedAt: start,
		heartbeatAt: start,
		expiresAt: expiry,
	});
	await db.insert(workResourceReservations).values({
		id: "resource",
		orgId: "org",
		workItemId: "work",
		admissionId: "admission",
		poolId: "pool",
		poolVersion: 1,
		resourceKey: "executor",
		quantity: 1,
		reservedAt: start,
		expiresAt: expiry,
	});
	await db.insert(workBudgetReservations).values({
		id: "budget",
		orgId: "org",
		workItemId: "work",
		admissionId: "admission",
		envelopeId: "envelope",
		envelopeVersion: 1,
		amountMicros: 1000,
		reservedAt: start,
		expiresAt: expiry,
	});
	return { db, sqlite };
}

it("limits resource reads to the approved targets on the live admitted revision and session", async () => {
	const { db } = await fixture();
	const skill = {
		kind: "skill" as const,
		id: "602e99cd-0da1-44db-ac33-58faf5af5d56",
	};
	const run = {
		kind: "skill_run" as const,
		id: "777bf619-16bd-4551-83ee-48a94631587c",
	};
	const request = {
		orgId: caller.orgId,
		workItemId: caller.workItemId,
		attemptId: caller.attemptId,
		principalId: caller.executor.id,
		sessionId: caller.sessionId,
		resource: skill,
		now: start,
	};
	expect(await hasWorkAttemptReadGrant(db, request)).toBe(false);
	await db.update(workItems).set({ resourceReadGrants: [skill, run] });
	expect(await hasWorkAttemptReadGrant(db, request)).toBe(true);
	expect(await hasWorkAttemptReadGrant(db, { ...request, resource: run })).toBe(
		true,
	);
	expect(
		await hasWorkAttemptReadGrant(db, {
			...request,
			resource: { ...skill, kind: "workspace" },
		}),
	).toBe(false);
	expect(
		await hasWorkAttemptReadGrant(db, {
			...request,
			sessionId: "other-session",
		}),
	).toBe(false);
	expect(
		await hasWorkAttemptReadGrant(db, { ...request, orgId: "other-org" }),
	).toBe(false);
	expect(await hasWorkAttemptReadGrant(db, { ...request, now: expiry })).toBe(
		false,
	);

	const replaced = await replaceWorkAdmissionSpecification(db, {
		orgId: caller.orgId,
		workItemId: caller.workItemId,
		expectedWorkItemVersion: 1,
		expectedAdmissionSpecRevision: "original",
		specification: { resources: [], budget: null, readGrants: [skill] },
		now: start,
	});
	expect(replaced.readGrants).toEqual([skill]);
	expect(await hasWorkAttemptReadGrant(db, request)).toBe(false);
});

it.each(["session", "other-session"])(
	"fences settlement after a Work edit by %s",
	async (editSession) => {
		const { db } = await fixture();
		// Two edits: the first moves the admission spec, the second the contract.
		await db.update(workItems).set({
			projectId: null,
			version: 2,
			admissionSpecRevision: "edited",
		});
		await db.update(workItems).set({
			version: 3,
			acceptanceContract: { version: 1, doneLooksLike: "Deliver evidence" },
		});
		await db
			.update(workAttempts)
			.set({ metadata: { lane: true, dispatchVersion: 1 }, version: 2 });
		await db.insert(workEvents).values(
			[2, 3].map((version) => ({
				id: `edit-${version}`,
				orgId: "org",
				workItemId: "work",
				eventType: "work.specification_updated",
				actorType: "external_agent" as const,
				actorId: "agent",
				actorSessionId: version === 2 ? editSession : "session",
				occurredAt: "2026-10-01T00:01:00.000Z",
				payload: { workItemVersion: version },
			})),
		);
		const result = settleWorkItemAttempt(db, {
			...caller,
			outcome: "succeeded",
			settledAt: "2026-10-01T00:02:00.000Z",
			completion: {
				actor: { type: "external_agent", id: "agent", sessionId: "session" },
				expectedWorkItemVersion: 3,
			},
			metadata: {
				laneResult: {
					outcome: "completed",
					workItemId: "work",
					workVersion: 1,
					contractVersion: 1,
					outcomeText: "Deliver evidence",
				},
			},
		});
		if (editSession === "session")
			await expect(result).resolves.toMatchObject({
				workItem: { disposition: "completed" },
				attempt: { outcome: "succeeded" },
			});
		else {
			await expect(result).rejects.toThrow(
				"Closeout requires admission for the current Work revision",
			);
			expect((await db.select().from(workAttempts))[0]?.outcome).toBeNull();
		}
	},
);

it("keeps owner-update saving, native delivery and explicit current-session acknowledgment separate before closeout", async () => {
	const { db } = await fixture();
	const at = "2026-10-01T00:01:00.000Z";
	await db
		.update(workItems)
		.set({ accountableOwnerType: "user", accountableOwnerId: "owner" });
	await addWorkItemComment(db, {
		id: "peer-note",
		orgId: "org",
		workItemId: "work",
		authorType: "user",
		authorId: "peer",
		body: "Progress note",
		createdAt: at,
	});
	expect(await db.select().from(workInteractions)).toHaveLength(0);
	const dispatcherNote = await addWorkItemComment(db, {
		id: "routing-note",
		orgId: "org",
		workItemId: "work",
		authorType: "user",
		authorId: "owner",
		body: "Clef chose a runner",
		createdAt: at,
		metadata: { source: "tedix-dispatcher" },
		recordActivity: true,
	});
	expect(dispatcherNote.authorId).toBe("owner");
	expect(
		await db
			.select()
			.from(workEvents)
			.where(eq(workEvents.id, dispatcherNote.id)),
	).toHaveLength(1);
	expect(await db.select().from(workInteractions)).toHaveLength(0);
	expect(await db.select().from(workAttemptMessages)).toHaveLength(0);
	// A system note written under the owner's name is not the owner speaking.
	await addWorkItemComment(db, {
		id: "agent-note",
		orgId: "org",
		workItemId: "work",
		authorType: "user",
		authorId: "owner",
		body: "Findings so far",
		createdAt: at,
		recordActivity: true,
		opensOwnerUpdate: false,
	});
	expect(await db.select().from(workInteractions)).toHaveLength(0);
	expect(await db.select().from(workAttemptMessages)).toHaveLength(0);
	await addWorkItemComment(db, {
		id: "owner-update",
		orgId: "org",
		workItemId: "work",
		authorType: "user",
		authorId: "owner",
		body: "Extend coordination to 00:04 without adding Attempts or budget.",
		createdAt: at,
		recordActivity: true,
		ownerUpdateMode: "unless_pending",
	});
	// A run posting with the owner's CLI or MCP login opens no second update
	// while it has not acknowledged the first, so refusals cannot loop.
	await addWorkItemComment(db, {
		id: "repeat-update",
		orgId: "org",
		workItemId: "work",
		authorType: "user",
		authorId: "owner",
		body: "Acknowledgment was refused",
		createdAt: at,
		recordActivity: true,
		ownerUpdateMode: "unless_pending",
	});
	const [request] = await db.select().from(workInteractions);
	const [saved] = await db.select().from(workAttemptMessages);
	expect(await db.select().from(workInteractions)).toHaveLength(1);
	expect(await db.select().from(workAttemptMessages)).toHaveLength(1);
	expect((await db.select().from(workAttempts))[0]).toMatchObject({
		version: 2,
		expiresAt: expiry,
		heartbeatAt: start,
	});
	expect(request).toMatchObject({
		id: "owner-update",
		kind: "coordination",
		targetType: "external_agent",
		targetId: "agent",
		status: "open",
	});
	expect(saved).toMatchObject({
		id: request!.id,
		deliveredAt: null,
		appliedAt: null,
	});
	const close = () =>
		settleWorkItemAttempt(db, {
			...caller,
			outcome: "cancelled",
			settledAt: at,
		});
	await expect(close()).rejects.toMatchObject({ code: "NOT_READY" });
	const delivered = await appendWorkAttemptSteps(db, {
		...caller,
		steps: [],
		at,
	});
	expect(delivered.pending.map((row) => row.id)).toEqual([saved!.id]);
	await appendWorkAttemptSteps(db, {
		...caller,
		steps: [],
		appliedMessageIds: [saved!.id],
		at,
	});
	await expect(close()).rejects.toMatchObject({ code: "NOT_READY" });
	// Each response moves the request to its version. Another session of the
	// same principal cannot acknowledge for this run.
	const respond = (
		id: string,
		version: number,
		session: { sessionId: string; externalSessionKey: string },
	) =>
		db.insert(workInteractionResponses).values({
			id,
			orgId: "org",
			interactionId: request!.id,
			resolvedRequestVersion: version,
			resolutionFence: id,
			responderType: "external_agent",
			responderId: "agent",
			responderSessionId: session.sessionId,
			responderExternalSessionKey: session.externalSessionKey,
			body: "Read",
			responseKind: "coordination_update",
			respondedAt: at,
		});
	const other = {
		sessionId: "other-session",
		externalSessionKey: "codex:other",
	};
	await respond("foreign-ack", 2, other);
	await expect(close()).rejects.toMatchObject({ code: "NOT_READY" });
	// This session's acknowledgment of an older version does not count.
	await respond("old-ack", 3, caller);
	await respond("foreign-note", 4, other);
	await expect(close()).rejects.toMatchObject({ code: "NOT_READY" });
	await respond("current-ack", 5, caller);
	expect((await close()).attempt.outcome).toBe("cancelled");
	// Late owner comments must not revive this terminal Attempt or enqueue more work.
	await addWorkItemComment(db, {
		id: "late-update",
		orgId: "org",
		workItemId: "work",
		authorType: "user",
		authorId: "owner",
		body: "Late note",
		createdAt: at,
	});
	expect(await db.select().from(workInteractions)).toHaveLength(1);
	expect(await db.select().from(workAttempts)).toHaveLength(1);
});

describe("Work review on hand-in", () => {
	const at = "2026-10-01T00:01:00.000Z";

	it.each(["coding", "research"] as const)(
		"releases a %s dependent and files a linked fix when its independent check fails",
		async (workKind) => {
			const { db } = await fixture();
			await db.update(workItems).set({
				workKind,
				accountableOwnerType: "user",
				accountableOwnerId: "owner",
			});
			await db.insert(workItems).values({
				id: "dependent",
				orgId: "org",
				title: "Dependent work",
				disposition: "accepted",
				admissionSpecRevision: "test",
				createdAt: start,
			});
			await db.insert(workItemRelations).values({
				id: "00000000-0000-4000-8000-0000000000d1",
				orgId: "org",
				fromWorkItemId: "work",
				toWorkItemId: "dependent",
				relationType: "blocks",
				createdAt: start,
			});
			const result = await settleWorkItemAttempt(db, {
				...caller,
				outcome: "landed_unverified",
				settledAt: at,
			});
			expect(result.workItem).toMatchObject({
				handedInAt: at,
				disposition: "accepted",
				reviewPolicy: "check",
			});
			const [check] = await db
				.select()
				.from(workItems)
				.where(eq(workItems.parentWorkItemId, "work"));
			expect(check).toMatchObject({
				id: result.workItem.reviewWorkItemId,
				executorId: "any-local",
				disposition: "accepted",
				metadata: {
					reviewStep: "check",
					reviewExcludedSessionId: "session",
					reviewExcludedSessionKey: "codex:session",
				},
			});
			const blockers = await db
				.select({ id: workItems.id })
				.from(workItems)
				.where(
					sql`${workItems.id} = 'work' AND ${blockingWorkItem(sql`${workItems}`)}`,
				);
			expect(blockers).toEqual([]);
			await db.insert(workAttempts).values([
				{
					id: "dependent-attempt",
					orgId: "org",
					workItemId: "dependent",
					executorType: "tedi",
					executorId: "worker",
					runtimeState: "running",
					attemptNumber: 1,
					startedAt: at,
					heartbeatAt: at,
					expiresAt: expiry,
				},
				{
					id: "check-attempt",
					orgId: "org",
					workItemId: check!.id,
					executorType: "tedi",
					executorId: "checker",
					runtimeState: "running",
					attemptNumber: 1,
					startedAt: at,
					heartbeatAt: at,
					expiresAt: expiry,
				},
			]);
			await settleWorkItemAttempt(db, {
				orgId: "org",
				workItemId: check!.id,
				attemptId: "check-attempt",
				executor: { type: "tedi", id: "checker" },
				outcome: "succeeded",
				settledAt: "2026-10-01T00:02:00.000Z",
				metadata: verdictMetadata({
					verdict: "fail",
					findings: ["The endpoint still returns 500"],
				}),
			});
			const [original] = await db
				.select()
				.from(workItems)
				.where(eq(workItems.id, "work"));
			expect(original).toMatchObject({
				disposition: "accepted",
				reviewRound: 1,
			});
			const [fix] = await db
				.select()
				.from(workItems)
				.where(eq(workItems.id, original!.reviewWorkItemId!));
			expect(fix).toMatchObject({
				parentWorkItemId: "work",
				workKind,
				metadata: { reviewStep: "fix" },
			});
			const [notice] = await db
				.select()
				.from(workItemComments)
				.where(eq(workItemComments.workItemId, "dependent"));
			expect(notice).toBeDefined();
			expect(notice!.body).toContain(fix!.id);
			expect(fix!.description).toContain("The endpoint still returns 500");
		},
	);

	async function handedInCheck(options: { startAttempt?: boolean } = {}) {
		const { db, sqlite } = await fixture();
		await db.update(workItems).set({
			accountableOwnerType: "user",
			accountableOwnerId: "owner",
		});
		const { workItem } = await settleWorkItemAttempt(db, {
			...caller,
			outcome: "succeeded",
			settledAt: at,
		});
		const checkId = workItem.reviewWorkItemId!;
		const startCheck = (number: number) =>
			db.insert(workAttempts).values({
				id: number === 1 ? "check-attempt" : `check-attempt-${number}`,
				orgId: "org",
				workItemId: checkId,
				executorType: "tedi",
				executorId: "checker",
				runtimeState: "running",
				attemptNumber: number,
				startedAt: at,
				heartbeatAt: at,
				expiresAt: expiry,
			});
		if (options.startAttempt !== false) await startCheck(1);
		const settleCheck = (
			outcome: "succeeded" | "failed" | "landed_unverified",
			metadata?: Record<string, JsonValue>,
			options: { number?: number; summary?: string } = {},
		) =>
			settleWorkItemAttempt(db, {
				orgId: "org",
				workItemId: checkId,
				attemptId: options.number
					? `check-attempt-${options.number}`
					: "check-attempt",
				executor: { type: "tedi", id: "checker" },
				outcome,
				settledAt: options.number
					? "2026-10-01T00:03:00.000Z"
					: "2026-10-01T00:02:00.000Z",
				metadata,
				summary: options.summary,
			});
		const original = async () =>
			(await db.select().from(workItems).where(eq(workItems.id, "work")))[0]!;
		const children = async () =>
			db.select().from(workItems).where(eq(workItems.parentWorkItemId, "work"));
		return { db, sqlite, checkId, startCheck, settleCheck, original, children };
	}

	it("completes a pending check policy no longer asks for and bundles the Work into one verification pass", async () => {
		const { db, checkId, original } = await handedInCheck();
		await db.update(projects).set({ metadata: {} });
		const now = "2026-10-01T00:10:00.000Z";
		expect(
			await completeWorkWaitingOnUnrequiredChecks(db, { orgId: "org", now }),
		).toBe(1);
		expect(await original()).toMatchObject({
			disposition: "completed",
			reviewPolicy: "none",
			reviewWorkItemId: null,
		});
		const [check] = await db
			.select()
			.from(workItems)
			.where(eq(workItems.id, checkId));
		expect(check?.disposition).toBe("cancelled");
		const pass = await openProductionVerificationPass(db, {
			orgId: "org",
			now,
			cadence: "after_release",
		});
		expect(pass?.workItemIds).toEqual(["work"]);
		const [row] = await db
			.select()
			.from(workItems)
			.where(eq(workItems.id, pass!.id));
		expect(row).toMatchObject({
			disposition: "accepted",
			executorId: "any-local",
			dispatchState: "ready",
		});
		expect(
			await openProductionVerificationPass(db, {
				orgId: "org",
				now,
				cadence: "after_release",
			}),
		).toBeUndefined();
	});

	it.each(["close", "recheck"] as const)(
		"lets the accountable owner %s after the check following a rethink fails",
		async (action) => {
			const { db, settleCheck, original, children } = await handedInCheck();
			await db
				.update(workItems)
				.set({ reviewRound: 3 })
				.where(eq(workItems.id, "work"));
			await settleCheck(
				"succeeded",
				verdictMetadata({ verdict: "fail", findings: ["Still broken"] }),
			);
			const fix = (await children()).find(
				(child) => child.metadata?.reviewStep === "fix",
			)!;
			expect(fix.dispatchState).toBe("held");
			const overdue = "2026-10-03T00:00:00.000Z";
			await recordOverdueWorkReviews(db, "org", overdue);
			expect(
				(await children()).find((child) => child.id === fix.id)?.dispatchState,
			).toBe("held");

			const sha = "d".repeat(40);
			if (action === "recheck") {
				// Reproduce a landed escalated fix with no new Check queued.
				await db
					.update(workItems)
					.set({ dispatchState: "ready" })
					.where(eq(workItems.id, fix.id));
				await db.insert(workAttempts).values({
					id: "fix-attempt",
					orgId: "org",
					workItemId: fix.id,
					executorType: "external_agent",
					executorId: "maker",
					executorSessionId: "fix-session",
					externalSessionKey: "codex:fix-session",
					runtimeState: "running",
					attemptNumber: 1,
					startedAt: at,
					heartbeatAt: at,
					expiresAt: expiry,
				});
				await settleWorkItemAttempt(db, {
					orgId: "org",
					workItemId: fix.id,
					attemptId: "fix-attempt",
					executor: { type: "external_agent", id: "maker" },
					sessionId: "fix-session",
					externalSessionKey: "codex:fix-session",
					outcome: "succeeded",
					settledAt: "2026-10-01T00:04:00.000Z",
					metadata: { laneResult: { commitSha: sha } },
				});
				expect((await original()).reviewWorkItemId).toBeNull();
			}

			const item = await original();
			const readiness = await readWorkItemReadiness(db, {
				orgId: "org",
				workItemId: item.id,
				derivedAt: overdue,
			});
			expect(
				readiness?.readiness.reasons.map((reason) => reason.detail).join(" "),
			).toContain("tedix work decide-review work");
			const decision = { action, reason: "Reviewed the independent evidence." };
			await expect(
				decideEscalatedWorkReview(db, item, "other-user", decision, overdue),
			).rejects.toThrow("accountable owner");
			const result = await decideEscalatedWorkReview(
				db,
				item,
				"owner",
				decision,
				overdue,
			);
			await expect(
				decideEscalatedWorkReview(db, item, "owner", decision, overdue),
			).rejects.toThrow("Work changed");
			const events = await db
				.select()
				.from(workEvents)
				.where(eq(workEvents.workItemId, item.id));
			expect(events.filter((event) => event.actorId === "owner")).toMatchObject(
				[
					{
						eventType:
							action === "close" ? "work.completed" : "work.review_queued",
						actorType: "user",
						payload: { ownerDecision: action, reason: decision.reason },
					},
				],
			);
			if (action === "close") {
				expect(result).toMatchObject({
					disposition: "completed",
					completedAt: overdue,
					reviewWorkItemId: null,
					reviewPolicy: "check",
				});
				expect(
					(await children()).find((child) => child.id === fix.id)?.disposition,
				).toBe("cancelled");
			} else {
				expect(result).toMatchObject({
					disposition: "accepted",
					reviewRound: 4,
					reviewPolicy: "check",
				});
				expect(
					(await children()).find(
						(child) => child.id === result.reviewWorkItemId,
					),
				).toMatchObject({
					disposition: "accepted",
					dispatchState: "ready",
					metadata: {
						reviewStep: "check",
						reviewVersion: `commits ${sha}`,
						reviewExcludedSessionId: "fix-session",
					},
				});
				expect(workReviewWaitDetail(result)).toContain(
					`for Work ${result.reviewWorkItemId}`,
				);
			}
		},
	);

	it("opens the next Check when a Fix lands without deployment proof", async () => {
		const { db, settleCheck, original } = await handedInCheck();
		await settleCheck(
			"succeeded",
			verdictMetadata({
				verdict: "fail",
				findings: ["The endpoint returns 500"],
			}),
		);
		const fixId = (await original()).reviewWorkItemId!;
		await db.insert(workAttempts).values({
			id: "fix-attempt",
			orgId: "org",
			workItemId: fixId,
			executorType: "tedi",
			executorId: "maker",
			runtimeState: "running",
			attemptNumber: 1,
			startedAt: at,
			heartbeatAt: at,
			expiresAt: expiry,
		});
		await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: fixId,
			attemptId: "fix-attempt",
			executor: { type: "tedi", id: "maker" },
			outcome: "landed_unverified",
			settledAt: "2026-10-01T00:03:00.000Z",
		});
		const parent = await original();
		expect(parent.reviewRound).toBe(1);
		expect(parent.reviewWorkItemId).not.toBe(fixId);
		const [check] = await db
			.select()
			.from(workItems)
			.where(eq(workItems.id, parent.reviewWorkItemId!));
		expect(check).toMatchObject({
			disposition: "accepted",
			dispatchState: "ready",
			metadata: { reviewStep: "check" },
		});
	});

	it("does not read a completed run without a verdict as a passed check", async () => {
		const { settleCheck, original } = await handedInCheck();
		await settleCheck("succeeded", {
			laneResult: { outcome: "completed", summary: "Checked on main" },
		});
		expect(await original()).toMatchObject({ disposition: "accepted" });
	});

	it("closes a detached failed Check and opens a Fix without reopening the original", async () => {
		const { db, checkId, settleCheck, original } = await handedInCheck();
		await db
			.update(workItems)
			.set({ disposition: "completed", reviewWorkItemId: null })
			.where(eq(workItems.id, "work"));
		await db
			.update(workItems)
			.set({ reviewOfWorkItemId: null })
			.where(eq(workItems.id, checkId));
		await settleCheck(
			"succeeded",
			verdictMetadata({
				verdict: "fail",
				findings: ["Search returns no results"],
			}),
		);
		expect(await original()).toMatchObject({
			disposition: "completed",
			reviewWorkItemId: null,
		});
		const [check] = await db
			.select()
			.from(workItems)
			.where(eq(workItems.id, checkId));
		expect(check).toMatchObject({
			disposition: "completed",
			metadata: { reviewVerdict: { verdict: "fail" } },
		});
		const fix = (await db.select().from(workItems)).find(
			(row) => row.metadata?.sourceCheckWorkItemId === checkId,
		);
		expect(fix).toMatchObject({
			disposition: "accepted",
			dispatchState: "ready",
			reviewOfWorkItemId: null,
			parentWorkItemId: "work",
			description: expect.stringContaining("Search returns no results"),
		});
	});

	it("reports malformed and refused verdicts on both items and gives the Check one retry", async () => {
		const { db, checkId, startCheck, settleCheck, original, children } =
			await handedInCheck();
		const malformed = await settleCheck(
			"succeeded",
			verdictMetadata({ verdict: "maybe" }),
		);
		expect(malformed.attempt.outcome).toBe("failed");
		expect(malformed.workItem.dispatchState).toBe("ready");
		await startCheck(2);
		const refused = await settleCheck("failed", undefined, {
			number: 2,
			summary:
				"Tedix refused the verdict (NOT_READY: owner update needs acknowledgment).",
		});
		expect(refused.workItem.dispatchState).toBe("held");
		expect(await original()).toMatchObject({
			disposition: "accepted",
			reviewRound: 0,
		});
		expect(await children()).toHaveLength(1);
		const comments = await db.select().from(workItemComments);
		for (const id of [checkId, "work"]) {
			const notes = comments
				.filter((row) => row.workItemId === id)
				.map((row) => row.body);
			expect(notes).toContainEqual(
				expect.stringContaining("A check must return a verdict"),
			);
			expect(notes).toContainEqual(
				expect.stringContaining("The Check will retry once"),
			);
			expect(notes).toContainEqual(
				expect.stringContaining("owner update needs acknowledgment"),
			);
			expect(notes).toContainEqual(
				expect.stringContaining("Automatic retry used"),
			);
		}

		const derivedAt = "2026-10-01T00:04:00.000Z";
		const read = () =>
			readWorkItemReadiness(db, {
				orgId: "org",
				workItemId: checkId,
				derivedAt,
			});
		const dispatch = () =>
			listWorkItemsPage(db, {
				orgId: "org",
				disposition: "accepted",
				executor: "any-local",
				dispatchReadyOnly: true,
				now: derivedAt,
			});
		expect((await read())?.readiness.ready).toBe(false);
		expect((await dispatch()).data.map((item) => item.id)).not.toContain(
			checkId,
		);
		await grantLaneAttempt(db, {
			orgId: "org",
			workItemId: checkId,
			attemptId: "check-attempt-2",
			actor: { type: "user", id: "owner" },
			expectedWorkItemVersion: refused.workItem.version,
			reason: "Allow one more run",
			now: derivedAt,
		});
		expect((await read())?.readiness.ready).toBe(true);
		expect((await dispatch()).data.map((item) => item.id)).toContain(checkId);
		const admission = await evaluateAndRecordWorkAdmission(db, {
			id: "check-retry-admission",
			orgId: "org",
			workItemId: checkId,
			expectedWorkItemVersion: refused.workItem.version,
			expectedAdmissionSpecRevision: refused.workItem.admissionSpecRevision,
			executorType: "external_agent",
			executorId: "agent",
			executorSessionId: "other-session",
			externalSessionKey: "codex:other",
			leaseTtlMs: 60_000,
			now: derivedAt,
		});
		expect(admission.rejectionReason).toBeNull();
		const executor = { type: "external_agent" as const, id: "agent" };
		const retry = await startWorkItemAttempt(db, {
			orgId: "org",
			workItemId: checkId,
			admissionId: admission.id,
			executor,
			sessionId: "other-session",
			externalSessionKey: "codex:other",
			expiresAt: admission.expiresAt,
			startedAt: derivedAt,
		});
		expect(retry.attempt.attemptNumber).toBe(3);
		const failedAgain = await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: checkId,
			attemptId: retry.attempt.id,
			executor,
			sessionId: "other-session",
			externalSessionKey: "codex:other",
			outcome: "failed",
			settledAt: "2026-10-01T00:04:30.000Z",
		});
		expect(failedAgain.workItem.dispatchState).toBe("held");
	});

	it("retries a passing Check against the revised checked item before settling", async () => {
		const { db, sqlite, settleCheck, original } = await handedInCheck();
		const batch = db.batch.bind(db);
		vi.spyOn(db, "batch").mockImplementationOnce((queries) => {
			sqlite.exec(
				"UPDATE work_items SET version = version + 1, title = 'Edited during closeout' WHERE id = 'work'",
			);
			return batch(queries);
		});
		const result = await settleCheck(
			"succeeded",
			verdictMetadata({ verdict: "pass", findings: [] }),
		);
		expect(result.workItem.disposition).toBe("completed");
		expect(await original()).toMatchObject({
			title: "Edited during closeout",
			disposition: "completed",
			reviewWorkItemId: null,
		});
	});

	it("treats landed_unverified on a check as a failed run, not a verdict", async () => {
		const { settleCheck, original, children, db, checkId } =
			await handedInCheck();
		await settleCheck("landed_unverified", {
			laneResult: { outcome: "landed_unverified", unverified: "no access" },
		});
		expect(await original()).toMatchObject({ disposition: "accepted" });
		expect(await children()).toHaveLength(1);
		const [attempt] = await db
			.select()
			.from(workAttempts)
			.where(eq(workAttempts.workItemId, checkId));
		expect(attempt!.outcome).toBe("failed");
	});

	it("waits for the designated lead to verify the missing Check prerequisite", async () => {
		const { settleCheck, original, children, checkId, db, sqlite } =
			await handedInCheck();
		const lead = "10000000-0000-4000-8000-000000000001";
		sqlite.exec(`INSERT INTO external_agent_principals
			(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
			VALUES ('${lead}','org','lead','Lead','active','api_key','lead-key','user','owner');
			INSERT INTO external_agent_sessions
			(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,status,started_at,last_seen_at)
			VALUES ('lead-session','org','${lead}','codex:lead','codex','1','openai','m','1','attested','active','${start}','${start}');`);
		await db
			.update(organizations)
			.set({
				metadata: {
					delegatedApprovals: { enabled: false, leadAgents: { owner: lead } },
				},
			})
			.where(eq(organizations.id, "org"));
		await settleCheck(
			"succeeded",
			verdictMetadata({
				verdict: "cannot_judge",
				missing: "production read access",
				missingCapability: "production_read",
				// Older prompts asked for a re-check time; it joins what is missing.
				recheckAt: "2026-10-04T00:00:00.000Z",
			}),
		);
		const waiting = await original();
		expect(waiting).toMatchObject({
			disposition: "accepted",
			reviewRound: 0,
			reviewWorkItemId: checkId,
		});
		const [check, ...others] = await children();
		expect(others).toHaveLength(0);
		expect(check).toMatchObject({
			dispatchState: "ready",
			requiredCapabilities: [],
			startAt: null,
		});
		expect(check!.metadata?.runBlock).toMatchObject({
			kind: "person",
			version: check!.version,
		});
		const [asked, ...more] = await db.select().from(workInteractions);
		expect(more).toHaveLength(0);
		expect(asked).toMatchObject({
			id: (check!.metadata?.runBlock as { interactionId: string })
				.interactionId,
			workItemId: checkId,
			kind: "question",
			status: "open",
			targetType: "external_agent",
			targetId: lead,
			expiresAt: null,
		});
		expect(asked!.prompt).toContain("production read access");
		expect(asked!.prompt).toContain("It can be judged from 2026-10-04");
		expect(asked!.prompt).toContain("Reply with evidence");
		const readiness = await readWorkItemReadiness(db, {
			orgId: "org",
			workItemId: "work",
			derivedAt: "2026-10-01T00:05:00.000Z",
		});
		expect(readiness?.readiness).toMatchObject({
			state: "landed_verifying",
			ready: false,
		});
		expect(readiness?.readiness.reasons[0]?.detail).toContain(
			"Waiting for the verification delegate",
		);
		expect(
			(await db.select().from(workItemComments)).map((c) => c.body).join(),
		).toContain("could not judge");
		expect(
			(await db.select().from(workEvents))
				.filter((e) => e.eventType === "work.review_cannot_judge")
				.map((e) => e.workItemId),
		).toEqual(["work"]);
		await respondToWorkInteraction(db, {
			id: "lead-response",
			orgId: "org",
			interactionId: asked!.id,
			expectedVersion: asked!.version,
			responder: {
				type: "external_agent",
				id: lead,
				sessionId: "lead-session",
				externalSessionKey: "codex:lead",
			},
			responseKind: "answer",
			body: "Read-only health check succeeded. See the Check evidence.",
			resolvesRequest: true,
			now: "2026-10-01T00:05:00.000Z",
		});
		expect(await getWorkRunBlockWait(db, "org", checkId, at)).toBeNull();
	});

	it("lets evidence the owner posts after a Check stopped meet its prerequisite", async () => {
		const { settleCheck, db, children } = await handedInCheck();
		await settleCheck(
			"succeeded",
			verdictMetadata({
				verdict: "cannot_judge",
				missing: "live page access",
				missingCapability: "live_ui",
			}),
		);
		const [check] = await children();
		const later = "2026-10-01T00:04:00.000Z";
		const post = (by: string, submittedAt: string) =>
			submitWorkItemEvidence(db, {
				orgId: "org",
				workItemId: "work",
				claimKey: "verification",
				kind: "test_report",
				uri: `https://example.invalid/${by}/${submittedAt}`,
				submittedBy: { type: "user", id: by },
				submittedAt,
			});
		await expect(post("member", later)).rejects.toThrow(/accountable owner/);
		// Evidence from before the Check stopped did not satisfy it then either.
		await post("owner", "2026-10-01T00:01:30.000Z");
		expect(await getWorkRunBlockWait(db, "org", check!.id, later)).toContain(
			"live page access",
		);
		await post("owner", later);
		expect(await getWorkRunBlockWait(db, "org", check!.id, later)).toBeNull();
	});

	it("puts the owner's posted report in a parked Check's brief and runs it again, once", async () => {
		// Checks c4aa59a1, 273b1aa7 and 038a7462 parked again beside the owner's posted evidence.
		const { settleCheck, db, children } = await handedInCheck();
		await settleCheck(
			"succeeded",
			verdictMetadata({
				verdict: "cannot_judge",
				missing: "an owner-only Save and test",
			}),
		);
		const [parked] = await children();
		const later = "2026-10-01T00:04:00.000Z";
		const share = (commentId: string) =>
			shareOwnerEvidenceWithParkedChecks(db, {
				orgId: "org",
				workItemId: "work",
				commentId,
				body: "Save and test passed at 12:39; ledger row 33577b2b.",
				at: later,
			});
		expect(await share("c1")).toEqual([parked!.id]);
		const [shared] = await children();
		expect(shared!.version).toBe(parked!.version + 1);
		expect(shared!.description).toContain("ledger row 33577b2b");
		expect(shared!.description).toContain("Verified from owner evidence:");
		expect(await getWorkRunBlockWait(db, "org", shared!.id, later)).toBeNull();
		// A released or running Check keeps the brief it runs with.
		expect(await share("c2")).toEqual([]);
		expect((await children())[0]!.version).toBe(shared!.version);
	});

	it.each([true, false])(
		"waits for Ship when the result is landed but not live (shipped: %s)",
		async (shipped) => {
			const { settleCheck, original, children, db } = await handedInCheck();
			const commitSha = "c".repeat(40);
			await settleCheck(
				"succeeded",
				verdictMetadata({
					verdict: "cannot_judge",
					missing: "API health reports an older deploy",
					blocked: { kind: "deploy", commitSha, surface: null },
				}),
			);
			expect(await original()).toMatchObject({
				disposition: "accepted",
				reviewRound: 0,
			});
			const [check, ...others] = await children();
			expect(others).toHaveLength(0);
			// The dispatcher honors a run blocker only on the version it names.
			expect(check!.metadata?.runBlock).toMatchObject({
				kind: "deploy",
				commitSha,
				version: check!.version,
			});
			const readiness = await readWorkItemReadiness(db, {
				orgId: "org",
				workItemId: "work",
				derivedAt: at,
			});
			expect(readiness?.readiness.state).toBe("landed_verifying");
			expect(readiness?.readiness.reasons[0]?.detail).toContain(commitSha);
			expect(await db.select().from(workInteractions)).toEqual([]);
			const due = "2026-10-03T00:00:00.000Z";
			const { reviewDueAt } = await original();
			if (shipped) {
				await releaseWorkDeployBlocks(db, {
					orgId: "org",
					liveCommits: [commitSha],
					surface: "all",
					now: at,
				});
				expect(await getWorkRunBlockWait(db, "org", check!.id, at)).toBeNull();
			}
			const day = "2026-10-01T00:00:00.000Z";
			expect(await listLiveWorkDeployments(db, "org", day, due)).toMatchObject({
				total: shipped ? 1 : 0,
				recent: shipped ? [{ id: "work", liveAt: at }] : [],
			});
			const before = await children();
			await recordOverdueWorkReviews(db, "org", due);
			await recordOverdueWorkReviews(db, "org", due);
			expect(await children()).toEqual(before);
			const wait = await getWorkRunBlockWait(db, "org", check!.id, due);
			if (shipped) expect(wait).toBeNull();
			else expect(wait).toContain(commitSha);
			expect(await db.select().from(workInteractions)).toEqual([]);
			expect(await listOpenWorkDeployBlockCommits(db, "org")).toEqual(
				shipped ? [] : [commitSha],
			);
			expect(
				(await db.select().from(workItemComments)).filter((c) =>
					c.body.startsWith("Review overdue"),
				),
			).toHaveLength(1);
			expect((await original()).reviewDueAt).toBe(reviewDueAt);
		},
	);

	it.each([
		["Desktop", "desktop"],
		["desktop-nightly", "desktop-nightly"],
		["desktop-nightly", "desktop"],
		["archive-lake", "archive-lake"],
		["example CMS theme", "example cms theme"],
	])(
		"keeps a Check waiting for an independent release (%s) until %s is published",
		async (requested, published) => {
			// Check a29f534c re-ran on every API/MCP/OS deploy while it waited for Tedix for Mac.
			const { settleCheck, children, db } = await handedInCheck();
			const commitSha = "d".repeat(40);
			await settleCheck(
				"succeeded",
				verdictMetadata({
					verdict: "cannot_judge",
					missing: "The requested surface has not released the fix",
					blocked: { kind: "deploy", commitSha, surface: requested },
				}),
			);
			const [check] = await children();
			expect(check!.metadata?.runBlock).toMatchObject({
				surface: requested.toLowerCase(),
			});
			const unrelated = ["all", "api", "cli"];
			if (requested === "Desktop") unrelated.push("desktop-nightly");
			for (const surface of unrelated) {
				expect(
					await listOpenWorkDeployBlockCommits(db, "org", surface),
				).toEqual([]);
				await releaseWorkDeployBlocks(db, {
					orgId: "org",
					liveCommits: [commitSha],
					surface,
					now: at,
				});
				expect(await getWorkRunBlockWait(db, "org", check!.id, at)).toContain(
					commitSha,
				);
			}
			expect(
				await listOpenWorkDeployBlockCommits(db, "org", published),
			).toEqual([commitSha]);
			await releaseWorkDeployBlocks(db, {
				orgId: "org",
				liveCommits: [commitSha],
				surface: published,
				now: at,
			});
			expect(await getWorkRunBlockWait(db, "org", check!.id, at)).toBeNull();
		},
	);

	it("leaves a linked Fix runnable after the original review deadline", async () => {
		const { db, settleCheck, original, children } = await handedInCheck();
		await settleCheck(
			"succeeded",
			verdictMetadata({ verdict: "fail", findings: ["Still broken"] }),
		);
		const parent = await original();
		const fix = (await children()).find(
			(child) => child.id === parent.reviewWorkItemId,
		);
		expect(fix).toMatchObject({
			disposition: "accepted",
			dispatchState: "ready",
			metadata: { reviewStep: "fix" },
		});

		const afterDeadline = new Date(Date.parse(parent.reviewDueAt!) + 1000);
		expect(
			await recordOverdueWorkReviews(db, "org", afterDeadline.toISOString()),
		).toBe(1);
		expect((await children()).find((child) => child.id === fix!.id)).toEqual(
			fix,
		);
		expect(await db.select().from(workInteractions)).toEqual([]);
	});

	it("offers a Check to another executor once its queued attempt misses the due time", async () => {
		const { db, checkId, original } = await handedInCheck({
			startAttempt: false,
		});
		await db.insert(workAttempts).values({
			id: "check-queued",
			orgId: "org",
			workItemId: checkId,
			executorType: "tedi",
			executorId: "checker",
			runtimeState: "queued",
			attemptNumber: 1,
			startedAt: at,
			heartbeatAt: at,
			expiresAt: "2026-10-30T00:00:00.000Z",
		});
		const due = Date.parse((await original()).reviewDueAt!);
		const attemptGate = async (derivedAt: string) =>
			(
				await readWorkItemReadiness(db, {
					orgId: "org",
					workItemId: checkId,
					derivedAt,
				})
			)?.readiness.gates.find((gate) => gate.gate === "attempt")?.evaluation;
		expect(await attemptGate(new Date(due - 1000).toISOString())).toBe(
			"failed",
		);
		const afterDue = new Date(due + 1000).toISOString();
		expect(await attemptGate(afterDue)).toBe("passed");
		expect(
			await findTimedOutAttempt(db, {
				orgId: "org",
				workItemId: checkId,
				at: afterDue,
			}),
		).toMatchObject({ id: "check-queued" });
	});

	it("converges: posts findings once, re-checks the change, asks for a rethink after three failures", async () => {
		const { db, checkId, settleCheck, original } = await handedInCheck();
		let n = 0;
		const run = async (
			workItemId: string,
			outcome: "succeeded",
			metadata: Record<string, JsonValue>,
		) => {
			const id = `run-${++n}`;
			await db.insert(workAttempts).values({
				id,
				orgId: "org",
				workItemId,
				executorType: "tedi",
				executorId: `runner-${n}`,
				runtimeState: "running",
				attemptNumber: n + 1,
				startedAt: at,
				heartbeatAt: at,
				expiresAt: expiry,
			});
			return settleWorkItemAttempt(db, {
				orgId: "org",
				workItemId,
				attemptId: id,
				executor: { type: "tedi", id: `runner-${n}` },
				outcome,
				settledAt: `2026-10-01T00:03:${String(n).padStart(2, "0")}.000Z`,
				metadata,
			});
		};
		const step = async () => {
			const id = (await original()).reviewWorkItemId!;
			return (
				await db.select().from(workItems).where(eq(workItems.id, id))
			)[0]!;
		};
		const notes = async () =>
			(
				await db
					.select()
					.from(workItemComments)
					.where(eq(workItemComments.workItemId, "work"))
			).map((c) => c.body);

		const [first] = await db
			.select()
			.from(workItems)
			.where(eq(workItems.id, checkId));
		expect(first!.description).toContain(
			"Check round 1. This verdict covers result version: attempt attempt.",
		);
		await settleCheck(
			"succeeded",
			verdictMetadata({
				verdict: "fail",
				findings: [
					"The endpoint returns 500",
					"[pre-existing] The login page is slow",
				],
			}),
		);
		expect((await original()).metadata?.reviewFindings).toEqual([
			expect.objectContaining({ id: "F1", text: "The endpoint returns 500" }),
			{
				id: "F2",
				text: "The login page is slow",
				round: 1,
				preExisting: true,
			},
		]);

		await run((await step()).id, "succeeded", {
			laneResult: { commitSha: "a".repeat(40) },
		});
		const second = await step();
		expect(second.description).toContain(
			`result version: commits ${"a".repeat(40)}`,
		);
		expect(second.description).toContain(
			"The last verdict (fail) covered version: attempt attempt. Check only what changed",
		);
		expect(second.description).toContain(
			"- F1 (round 1): The endpoint returns 500",
		);
		await run(second.id, "succeeded", {
			laneResult: {
				outcome: "review_verdict",
				verdict: "fail",
				findings: [
					"The endpoint returns 500",
					"Every list query drops the organization filter",
				],
			},
		});
		const posted = await notes();
		expect(
			posted.filter((b) => b.includes("F1: The endpoint returns 500")),
		).toHaveLength(1);
		expect(posted.at(-1)).toContain("Still open: F1.");
		expect(posted.at(-1)).toContain(
			"F3: Every list query drops the organization filter",
		);

		await run((await step()).id, "succeeded", {
			laneResult: { commitSha: "b".repeat(40) },
		});
		await run((await step()).id, "succeeded", {
			laneResult: {
				outcome: "review_verdict",
				verdict: "fail",
				findings: ["F3"],
			},
		});
		const rethink = await step();
		expect(await original()).toMatchObject({ reviewRound: 3 });
		expect(rethink).toMatchObject({
			dispatchState: "ready",
			metadata: { reviewStep: "fix", reviewRethink: true },
		});
		expect(rethink.title).toMatch(/^Rethink: /);
		expect(rethink.description).toContain("open now: F3");
		expect(workReviewWaitDetail(await original())).toContain(
			`for Work ${rethink.id}`,
		);

		await run(rethink.id, "succeeded", {
			laneResult: { commitSha: "c".repeat(40) },
		});
		const last = await step();
		await run(last.id, "succeeded", {
			laneResult: {
				outcome: "review_verdict",
				verdict: "pass",
				coversVersion: `commits ${"b".repeat(40)}`,
			},
		});
		expect(await original()).toMatchObject({ disposition: "accepted" });
		expect((await notes()).at(-1)).toContain("this one named another version");
		await run(last.id, "succeeded", {
			laneResult: {
				outcome: "review_verdict",
				verdict: "pass",
				coversVersion: last.metadata?.reviewVersion as string,
			},
		});
		expect(await original()).toMatchObject({
			disposition: "completed",
			metadata: { reviewRoundsToPass: 4 },
		});
		const [completed] = await db
			.select()
			.from(workEvents)
			.where(
				sql`${workEvents.workItemId} = 'work' AND ${workEvents.eventType} = 'work.completed'`,
			);
		expect(completed!.payload).toMatchObject({
			roundsToPass: 4,
			version: `commits ${"c".repeat(40)}`,
		});
	});

	it("keeps a failed verdict that names only pre-existing findings", async () => {
		const { settleCheck, original } = await handedInCheck();
		await settleCheck(
			"succeeded",
			verdictMetadata({
				verdict: "fail",
				findings: ["[pre-existing] Every export drops the time zone"],
			}),
		);
		expect(await original()).toMatchObject({
			disposition: "accepted",
			reviewRound: 1,
			metadata: { reviewLastVerdict: { verdict: "fail" } },
		});
	});

	it("never creates a review of a review step", async () => {
		const { db, checkId } = await handedInCheck();
		await db
			.update(workItems)
			.set({ reviewPolicy: "check" })
			.where(eq(workItems.id, checkId));
		await expect(
			(async () => {
				await settleWorkItemAttempt(db, {
					orgId: "org",
					workItemId: checkId,
					attemptId: "check-attempt",
					executor: { type: "tedi", id: "checker" },
					outcome: "succeeded",
					settledAt: "2026-10-01T00:03:00.000Z",
					metadata: verdictMetadata({ verdict: "pass" }),
				});
				return (
					await db
						.select()
						.from(workItems)
						.where(eq(workItems.parentWorkItemId, checkId))
				).length;
			})(),
		).resolves.toBe(0);
	});

	it("lets the only runner identity check its own Work in a fresh session", async () => {
		const { db } = await fixture();
		await settleWorkItemAttempt(db, {
			...caller,
			outcome: "landed_unverified",
			settledAt: at,
		});
		const [check] = await db
			.select()
			.from(workItems)
			.where(eq(workItems.parentWorkItemId, "work"));
		// The same identity ("agent") with a new session is admitted ...
		expect(
			isReviewExcludedSession(check!, {
				sessionId: "fresh",
				sessionKey: "codex:fresh",
			}),
		).toBe(false);
		// ... but the original session never reviews itself.
		expect(
			isReviewExcludedSession(check!, {
				sessionId: "session",
				sessionKey: "codex:other",
			}),
		).toBe(true);
	});

	it("leaves a Check that is running at its deadline to settle on its own", async () => {
		const { db, sqlite, children } = await handedInCheck();
		const due = "2026-10-03T00:00:00.000Z";
		sqlite.exec("DROP TRIGGER work_attempt_admission_update_guard");
		await db
			.update(workAttempts)
			.set({ expiresAt: "2026-10-04T00:00:00.000Z" })
			.where(eq(workAttempts.id, "check-attempt"));
		const before = await children();
		await recordOverdueWorkReviews(db, "org", due);
		expect(await children()).toEqual(before);
		expect(await db.select().from(workInteractions)).toEqual([]);
		expect(
			(await db.select().from(workItemComments)).map((c) => c.body).join(),
		).not.toContain("Review overdue");
	});

	it("never opens a second check while the original has one open", async () => {
		const { db } = await fixture();
		await db.update(workItems).set({
			accountableOwnerType: "user",
			accountableOwnerId: "owner",
		});
		const result = await settleWorkItemAttempt(db, {
			...caller,
			outcome: "succeeded",
			settledAt: at,
		});
		await db
			.update(workItems)
			.set({ reviewPolicy: "approval" })
			.where(eq(workItems.id, "work"));
		const [current] = await db
			.select()
			.from(workItems)
			.where(eq(workItems.id, "work"));
		await expect(
			changePendingWorkReviewPolicy(
				db,
				current!,
				"check",
				{ type: "user", id: "owner" },
				"2026-10-01T00:02:00.000Z",
			),
		).rejects.toThrow();
		const checks = await db
			.select({ id: workItems.id })
			.from(workItems)
			.where(eq(workItems.parentWorkItemId, "work"));
		expect(checks).toEqual([{ id: result.workItem.reviewWorkItemId }]);
	});

	it.each(["none", "approval"] as const)(
		"applies the %s hand-in policy",
		async (reviewPolicy) => {
			const { db } = await fixture();
			await db.update(projects).set({ metadata: {} });
			await db.update(workItems).set({
				reviewPolicy,
				accountableOwnerType: "user",
				accountableOwnerId: "owner",
			});
			const result = await settleWorkItemAttempt(db, {
				...caller,
				outcome: "succeeded",
				settledAt: at,
			});
			expect(result.workItem).toMatchObject({
				handedInAt: at,
				disposition: reviewPolicy === "none" ? "completed" : "accepted",
				reviewerId: reviewPolicy === "approval" ? "owner" : null,
			});
			const blockers = await db
				.select({ id: workItems.id })
				.from(workItems)
				.where(blockingWorkItem(sql`${workItems}`));
			expect(blockers).toEqual(
				reviewPolicy === "approval" ? [{ id: "work" }] : [],
			);
			if (reviewPolicy === "approval") {
				const approval = {
					orgId: "org",
					workItemId: "work",
					completedAt: "2026-10-01T00:02:00.000Z",
				};
				await expect(
					completeWorkItem(db, {
						...approval,
						actor: { type: "user", id: "other" },
					}),
				).rejects.toThrow("assigned reviewer");
				await expect(
					completeWorkItem(db, {
						...approval,
						actor: { type: "user", id: "owner" },
					}),
				).resolves.toMatchObject({ disposition: "completed" });
				expect(
					await db
						.select({ id: workItems.id })
						.from(workItems)
						.where(blockingWorkItem(sql`${workItems}`)),
				).toEqual([]);
			}
		},
	);

	it("returns a landed hand-in once without releasing dependent Work", async () => {
		const { db, sqlite } = await fixture();
		await db.update(workItems).set({
			reviewPolicy: "approval",
			reviewerType: "user",
			reviewerId: "owner",
			executorType: "external_agent",
			executorId: "any-local",
			accountableOwnerType: "user",
			accountableOwnerId: "owner",
		});
		const { workItem: handedIn } = await settleWorkItemAttempt(db, {
			...caller,
			outcome: "landed_unverified",
			settledAt: at,
			metadata: {
				settlement: { mode: "commit", commitShas: ["a".repeat(40)] },
			},
		});
		await db.insert(workItems).values({
			id: "dependent",
			orgId: "org",
			projectId: "area",
			title: "Dependent Work",
			disposition: "accepted",
			riskLevel: "low",
			admissionSpecRevision: "dependent-revision",
			createdAt: start,
		});
		await db.insert(workItemRelations).values({
			id: "dependent-edge",
			orgId: "org",
			fromWorkItemId: "work",
			toWorkItemId: "dependent",
			relationType: "blocks",
			createdAt: start,
		});
		const params = {
			reviewerId: "owner",
			expectedVersion: handedIn.version,
			reason: "  Add the missing receipt.  ",
		};
		const results = await Promise.allSettled([
			sendBackWorkHandIn(db, handedIn, params),
			sendBackWorkHandIn(db, handedIn, { ...params, reason: "Other reason" }),
		]);
		expect(
			results.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		const winner = results.find(
			(result) => result.status === "fulfilled",
		)!.value;
		expect(winner).toMatchObject({
			disposition: "accepted",
			reviewPolicy: "approval",
			handedInAt: null,
			handedInAttemptId: null,
			reviewDueAt: null,
			dispatchState: "ready",
		});
		expect(
			(
				await listWorkItemsPage(db, {
					orgId: "org",
					awaitingApprovalBy: "owner",
				})
			).data,
		).toEqual([]);
		const feedback = await db
			.select()
			.from(workItemComments)
			.where(eq(workItemComments.authorId, "owner"));
		expect(feedback.map((comment) => comment.body)).toEqual([
			`Sent back for changes: ${(winner.metadata?.handInFeedback as { reason: string }).reason}`,
		]);
		expect(
			await db
				.select()
				.from(workEvents)
				.where(eq(workEvents.eventType, "work.hand_in_sent_back")),
		).toHaveLength(1);
		const [state] = await db
			.select({
				landed: landedAndUnverified(db, sql`${"org"}`, sql`${"work"}`).as(
					"landed",
				),
			})
			.from(workItems);
		expect(state?.landed).toBe(0);
		expect(
			(
				await listWorkItemsPage(db, {
					orgId: "org",
					executor: "any-local",
					dispatchReadyOnly: true,
				})
			).data.map((item) => item.id),
		).toContain("work");
		expect(() =>
			sqlite.exec(`
			INSERT INTO work_admissions
				(id, org_id, work_item_id, work_item_version, admission_spec_revision,
				 executor_type, executor_id, decision, decided_at, created_at, expires_at)
			VALUES ('dependent-admission', 'org', 'dependent', 1, 'dependent-revision',
				'human', 'owner', 'admitted', '${start}', '${start}', '${expiry}');
		`),
		).toThrow("admission dependency blocked");
		await expect(
			completeWorkItem(db, {
				orgId: "org",
				workItemId: "work",
				actor: { type: "user", id: "owner" },
				expectedWorkItemVersion: handedIn.version,
			}),
		).rejects.toThrow("new hand-in");
	});

	it("honors a person's change from approval to Check", async () => {
		const { db } = await fixture();
		await db.update(workItems).set({
			reviewPolicy: "approval",
			accountableOwnerType: "user",
			accountableOwnerId: "owner",
		});
		const handedIn = await settleWorkItemAttempt(db, {
			...caller,
			outcome: "succeeded",
			settledAt: at,
		});
		const changed = await changePendingWorkReviewPolicy(
			db,
			handedIn.workItem,
			"check",
			{ type: "user", id: "owner" },
			"2026-10-01T00:02:00.000Z",
		);
		expect(changed).toMatchObject({
			disposition: "accepted",
			reviewPolicy: "check",
			reviewWorkItemId: expect.any(String),
		});
	});

	it("shows a missing Check in readiness and queues it once when requested", async () => {
		const { db } = await fixture();
		await db.update(workItems).set({
			reviewPolicy: "approval",
			accountableOwnerType: "user",
			accountableOwnerId: "owner",
		});
		await settleWorkItemAttempt(db, {
			...caller,
			outcome: "succeeded",
			settledAt: at,
		});
		const [unassigned] = await db
			.update(workItems)
			.set({ reviewPolicy: "check", reviewDueAt: null })
			.where(eq(workItems.id, "work"))
			.returning();
		const requestedAt = "2026-10-01T00:02:00.000Z";
		const readiness = await readWorkItemReadiness(db, {
			orgId: "org",
			workItemId: "work",
			derivedAt: requestedAt,
		});
		expect(readiness?.readiness.reasons[0]?.detail).toBe(
			"Handed in. Waiting for an independent Check to be assigned.",
		);

		const actor = { type: "user", id: "owner" };
		const changed = await changePendingWorkReviewPolicy(
			db,
			unassigned!,
			"check",
			actor,
			requestedAt,
		);
		expect(changed.reviewDueAt).toBeTruthy();
		const retried = await changePendingWorkReviewPolicy(
			db,
			changed,
			"check",
			actor,
			requestedAt,
		);
		expect(retried.reviewWorkItemId).toBe(changed.reviewWorkItemId);
		expect(
			await db
				.select()
				.from(workItems)
				.where(eq(workItems.reviewOfWorkItemId, "work")),
		).toMatchObject([
			{
				id: changed.reviewWorkItemId,
				metadata: { reviewStep: "check", reviewExcludedSessionId: "session" },
			},
		]);
	});

	it("honors an explicit Check after self-verification and records a lead's closeout on both items", async () => {
		const { db } = await fixture();
		await db.update(projects).set({ metadata: {} });
		await db.update(workItems).set({ reviewPolicy: "check" });
		await db.insert(workEvidence).values({
			id: "proof",
			orgId: "org",
			workItemId: "work",
			attemptId: "attempt",
			claimKey: "verification",
			kind: "test_report",
			uri: "https://example.test/proof",
			submittedByType: "external_agent",
			submittedById: "agent",
			submittedAt: start,
		});
		const result = await settleWorkItemAttempt(db, {
			...caller,
			outcome: "succeeded",
			settledAt: at,
		});
		expect(result.workItem).toMatchObject({
			disposition: "accepted",
			reviewPolicy: "check",
			reviewWorkItemId: expect.any(String),
			reviewDueAt: new Date(Date.parse(at) + 86_400_000).toISOString(),
		});
		expect(
			await completeWorkWaitingOnUnrequiredChecks(db, {
				orgId: "org",
				now: "2026-10-01T00:10:00.000Z",
			}),
		).toBe(0);
		const checkId = result.workItem.reviewWorkItemId!;
		const [check] = await db
			.select()
			.from(workItems)
			.where(eq(workItems.id, checkId));
		const closedAt = "2026-10-01T00:02:00.000Z";
		const note = "I verified the delivered result.";
		await expect(
			completeCheckedWork(db, check!, "owner", "  ", closedAt),
		).rejects.toThrow("Add a note");
		await expect(
			completeCheckedWork(db, check!, "owner", note, closedAt),
		).resolves.toMatchObject({ disposition: "completed" });
		const [parent] = await db
			.select()
			.from(workItems)
			.where(eq(workItems.id, "work"));
		expect(parent).toMatchObject({
			disposition: "completed",
			reviewWorkItemId: null,
			reviewDueAt: null,
		});
		const events = await db
			.select()
			.from(workEvents)
			.where(eq(workEvents.eventType, "work.completed"));
		expect(
			events
				.map((event) => [event.workItemId, event.payload.reason, event.actorId])
				.sort(),
		).toEqual(
			[
				[checkId, note, "owner"],
				["work", note, "owner"],
			].sort(),
		);
		const comments = await db
			.select()
			.from(workItemComments)
			.where(eq(workItemComments.body, note));
		expect(
			comments.map((comment) => [comment.workItemId, comment.authorId]).sort(),
		).toEqual(
			[
				[checkId, "owner"],
				["work", "owner"],
			].sort(),
		);
	});

	it("lets the owner close landed Work that no Check waits on, and refuses unlanded Work", async () => {
		const { db } = await fixture();
		const [accepted] = await db
			.select()
			.from(workItems)
			.where(eq(workItems.id, "work"));
		const closedAt = "2026-10-01T00:02:00.000Z";
		await expect(
			completeCheckedWork(db, accepted!, "owner", "Superseded.", closedAt),
		).rejects.toThrow("not waiting for an independent Check");
		await db.update(workItems).set({ landedAt: start });
		const [landed] = await db
			.select()
			.from(workItems)
			.where(eq(workItems.id, "work"));
		await expect(
			completeCheckedWork(db, landed!, "owner", "Superseded.", closedAt),
		).resolves.toMatchObject({
			disposition: "completed",
			completedAt: closedAt,
		});
	});

	async function landedFix(db: Awaited<ReturnType<typeof fixture>>["db"]) {
		await db.update(workItems).set({
			riskLevel: "medium",
			reviewPolicy: "check",
			handedInAt: start,
			landedAt: start,
			reviewWorkItemId: "fix",
			reviewRound: 1,
		});
		await db.insert(workItems).values({
			id: "fix",
			orgId: "org",
			title: "Fix: Lease fixture",
			disposition: "accepted",
			riskLevel: "medium",
			reviewPolicy: "none",
			reviewOfWorkItemId: "work",
			parentWorkItemId: "work",
			landedAt: start,
			metadata: { reviewStep: "fix" },
			admissionSpecRevision: "fix-revision",
			createdAt: start,
		});
		return (
			await db.select().from(workItems).where(eq(workItems.id, "fix"))
		)[0]!;
	}

	it("lets the owner close a landed Fix and Work a landed Attempt holds, but not Work with an open Check", async () => {
		const { db } = await fixture();
		const closedAt = "2026-10-01T00:02:00.000Z";
		const fix = await landedFix(db);
		await expect(
			completeCheckedWork(db, fix, "owner", "Fix landed.", closedAt),
		).resolves.toMatchObject({ disposition: "completed" });

		// landedAt is unset, but the latest landing on main holds the Work.
		await db.insert(workItems).values({
			id: "held",
			orgId: "org",
			title: "Held by a landing",
			disposition: "accepted",
			reviewPolicy: "none",
			admissionSpecRevision: "held-revision",
			createdAt: start,
		});
		await db.insert(workAttempts).values({
			id: "landing",
			orgId: "org",
			workItemId: "held",
			executorType: "external_agent",
			executorId: "agent",
			executorSessionId: "session",
			externalSessionKey: "codex:session",
			runtimeState: "finished",
			outcome: "landed_unverified",
			attemptNumber: 1,
			startedAt: start,
			heartbeatAt: start,
			expiresAt: expiry,
			finishedAt: start,
			metadata: {
				settlement: { mode: "commit", commitShas: ["a".repeat(40)] },
			},
		});
		const [held] = await db
			.select()
			.from(workItems)
			.where(eq(workItems.id, "held"));
		await expect(
			completeCheckedWork(db, held!, "owner", "Landed result holds.", closedAt),
		).resolves.toMatchObject({ disposition: "completed" });

		await db.insert(workItems).values({
			id: "check",
			orgId: "org",
			title: "Check",
			disposition: "accepted",
			reviewOfWorkItemId: "critical",
			metadata: { reviewStep: "check" },
			admissionSpecRevision: "check-revision",
			createdAt: start,
		});
		await db.insert(workItems).values({
			id: "critical",
			orgId: "org",
			title: "Critical",
			disposition: "accepted",
			riskLevel: "critical",
			reviewPolicy: "check",
			handedInAt: start,
			landedAt: start,
			reviewWorkItemId: "check",
			admissionSpecRevision: "critical-revision",
			createdAt: start,
		});
		const [critical] = await db
			.select()
			.from(workItems)
			.where(eq(workItems.id, "critical"));
		await expect(
			completeCheckedWork(db, critical!, "owner", "Skip it.", closedAt),
		).rejects.toThrow("not waiting for an independent Check");
	});

	it("completes landed low and medium risk Work from the backlog and leaves high risk, fresh landings and requested reruns", async () => {
		const { db } = await fixture();
		await db.update(projects).set({ metadata: {} });
		await landedFix(db);
		const now = "2026-10-02T12:00:00.000Z";
		await db.insert(workItems).values(
			[
				{ id: "high", riskLevel: "high" as const, landedAt: start },
				{
					id: "fresh",
					riskLevel: "medium" as const,
					landedAt: "2026-10-02T11:00:00.000Z",
				},
				{
					id: "escalated",
					riskLevel: "medium" as const,
					landedAt: start,
					handedInAt: start,
					reviewPolicy: "check" as const,
					reviewRound: 4,
				},
				{ id: "held", riskLevel: "medium" as const },
				{ id: "rerun", riskLevel: "medium" as const },
			].map((row) => ({
				orgId: "org",
				title: row.id,
				disposition: "accepted" as const,
				admissionSpecRevision: `${row.id}-revision`,
				createdAt: start,
				...row,
			})),
		);
		// Both landed without landedAt; a person asked to run "rerun" again.
		await db.insert(workAttempts).values(
			["held", "rerun"].map((workItemId) => ({
				id: `${workItemId}-landing`,
				orgId: "org",
				workItemId,
				executorType: "external_agent" as const,
				executorId: "agent",
				executorSessionId: "session",
				externalSessionKey: "codex:session",
				runtimeState: "finished" as const,
				outcome: "landed_unverified" as const,
				attemptNumber: 1,
				startedAt: start,
				heartbeatAt: start,
				expiresAt: expiry,
				finishedAt: start,
				metadata: {
					settlement: { mode: "commit", commitShas: ["a".repeat(40)] },
				},
			})),
		);
		await db.insert(workEvents).values({
			id: "rerun-request",
			orgId: "org",
			workItemId: "rerun",
			eventType: "work.specification_updated",
			actorType: "user",
			actorId: "owner",
			occurredAt: "2026-10-01T06:00:00.000Z",
			payload: { ownerStarted: true },
		});
		expect(await completeLandedWork(db, { orgId: "org", now })).toBe(4);
		const rows = await db
			.select({
				id: workItems.id,
				disposition: workItems.disposition,
				reviewWorkItemId: workItems.reviewWorkItemId,
			})
			.from(workItems);
		expect(
			Object.fromEntries(rows.map((row) => [row.id, row.disposition])),
		).toEqual({
			work: "completed",
			fix: "completed",
			escalated: "completed",
			held: "completed",
			high: "accepted",
			fresh: "accepted",
			rerun: "accepted",
		});
		expect(rows.find((row) => row.id === "work")?.reviewWorkItemId).toBeNull();
		const [held] = await db
			.select()
			.from(workItems)
			.where(eq(workItems.id, "held"));
		expect(held).toMatchObject({
			reviewPolicy: "none",
			handedInAttemptId: "held-landing",
		});
		expect(await completeLandedWork(db, { orgId: "org", now })).toBe(0);
	});

	it("respects a person's explicit none policy in an area that normally checks", async () => {
		const { db } = await fixture();
		await db.update(workItems).set({ metadata: { reviewSkippedByUser: true } });
		const settled = await settleWorkItemAttempt(db, {
			...caller,
			outcome: "succeeded",
			settledAt: at,
		});
		expect(settled.workItem).toMatchObject({
			disposition: "completed",
			reviewPolicy: "none",
			reviewWorkItemId: null,
		});
	});
	it("sends Work in an always-check area to a check with the area's reason on the item", async () => {
		const { db } = await fixture();
		await db.insert(workEvidence).values({
			id: "proof",
			orgId: "org",
			workItemId: "work",
			attemptId: "attempt",
			claimKey: "verification",
			kind: "test_report",
			uri: "https://example.test/proof",
			submittedByType: "external_agent",
			submittedById: "agent",
			submittedAt: start,
		});
		const result = await settleWorkItemAttempt(db, {
			...caller,
			outcome: "succeeded",
			settledAt: at,
		});
		expect(result.workItem).toMatchObject({
			disposition: "accepted",
			reviewPolicy: "check",
		});
		expect(
			await db
				.select({ body: workItemComments.body })
				.from(workItemComments)
				.where(eq(workItemComments.workItemId, "work")),
		).toEqual([
			{
				body: "Sent to an independent check: Billing always gets an independent check: Changes invoices",
			},
		]);
	});

	it("completes medium-risk Work that landed unverified, even on its third hand-in", async () => {
		const { db } = await fixture();
		await db.update(projects).set({ metadata: {} });
		await db.update(workAttempts).set({ attemptNumber: 3, version: 2 });
		await db.insert(workAttempts).values(
			["first", "second"].map((id, index) => ({
				id,
				orgId: "org",
				workItemId: "work",
				admissionId: `admission-${id}`,
				executorType: "external_agent" as const,
				executorId: "agent",
				executorSessionId: `${id}-session`,
				externalSessionKey: `codex:${id}`,
				runtimeState: "finished" as const,
				outcome: "landed_unverified" as const,
				attemptNumber: index + 1,
				startedAt: start,
				heartbeatAt: start,
				expiresAt: start,
				finishedAt: start,
			})),
		);
		const result = await settleWorkItemAttempt(db, {
			...caller,
			outcome: "landed_unverified",
			settledAt: at,
		});
		expect(result.workItem).toMatchObject({
			disposition: "completed",
			reviewPolicy: "none",
			reviewWorkItemId: null,
		});
	});

	it("keeps Work whose risk the project's review risks name for a check, even with evidence", async () => {
		const { db } = await fixture();
		await db.update(projects).set({
			metadata: {
				reviewRule: { alwaysCheck: false, reviewRisks: ["medium", "high"] },
			},
		});
		await db.insert(workEvidence).values({
			id: "proof",
			orgId: "org",
			workItemId: "work",
			attemptId: "attempt",
			claimKey: "verification",
			kind: "test_report",
			uri: "https://example.test/proof",
			submittedByType: "external_agent",
			submittedById: "agent",
			submittedAt: start,
		});
		const result = await settleWorkItemAttempt(db, {
			...caller,
			outcome: "succeeded",
			settledAt: at,
		});
		expect(result.workItem).toMatchObject({
			disposition: "accepted",
			reviewPolicy: "check",
		});
	});
});

describe("Attempt lease write fences", () => {
	it.each([
		["Which test fixture covers this case?", true, "tedi"],
		["Which test fixture covers this case?", false, null],
		["Can you sign in and complete OAuth consent?", true, "user"],
		["Can you approve the invoice payment?", true, "user"],
		["Can you approve this request?", true, "user"],
		["Can you sign the NDA?", true, "user"],
		["Can you decide what to do next?", true, "escalated"],
		["Is the evidence on the linked Work sufficient?", false, "judged"],
	])(
		"routes the blocker %s with delegate configured=%s",
		async (question, delegate, targetType) => {
			const { db, sqlite } = await fixture();
			const at = "2026-10-01T00:01:00.000Z";
			await db.update(workItems).set({
				accountableOwnerType: "user",
				accountableOwnerId: "owner",
				acceptanceContract: { version: 1, doneLooksLike: "Deliver evidence" },
			});
			await db
				.update(workAttempts)
				.set({ metadata: { lane: true }, version: 2 });
			const addDelegate = () =>
				sqlite.exec(`INSERT INTO tedis (id, organization_id, owner_user_id, name, slug, status)
				VALUES ('verifier', 'org', 'owner', 'Verifier', 'verifier', 'active')`);
			if (delegate) addDelegate();
			await settleWorkItemAttempt(db, {
				...caller,
				outcome: "cancelled",
				settledAt: at,
				metadata: {
					laneResult: {
						outcome: "blocked",
						workItemId: "work",
						workVersion: 1,
						contractVersion: 1,
						outcomeText: "Deliver evidence",
						blocked: { kind: "person", question },
					},
				},
			});
			expect(await getWorkRunBlockWait(db, "org", "work", at)).toContain(
				question,
			);
			const initiallyAssigned = targetType === "user" || targetType === "tedi";
			expect(await db.select().from(workInteractions)).toHaveLength(
				initiallyAssigned ? 1 : 0,
			);
			// Triage could not classify it: it escalates one level, never waits.
			if (targetType === "escalated")
				expect(
					await reconcileUnassignedRunQuestions(db, "org", at, {
						judge: async () => null,
					}),
				).toBe(1);
			else if (!initiallyAssigned) {
				const judge =
					targetType === "judged"
						? async () => "investigate" as const
						: undefined;
				expect(
					await reconcileUnassignedRunQuestions(db, "org", at, { judge }),
				).toBe(0);
				addDelegate();
				const counts = await Promise.all([
					reconcileUnassignedRunQuestions(db, "org", at, { judge }),
					reconcileUnassignedRunQuestions(db, "org", at, { judge }),
				]);
				expect(counts.sort()).toEqual([0, 1]);
				expect(await getWorkRunBlockWait(db, "org", "work", at)).toContain(
					question,
				);
			}
			const [request, ...duplicates] = await db.select().from(workInteractions);
			expect(duplicates).toEqual([]);
			expect(await db.select().from(workInteractionResponses)).toEqual([]);
			expect(request).toMatchObject({
				status: "open",
				targetType: targetType === "user" ? "user" : "tedi",
				targetId: targetType === "user" ? "owner" : "verifier",
			});
			if (targetType === "user") return;
			expect(request!.prompt).toContain("cite it in your answer");
			await respondToWorkInteraction(db, {
				id: "fixture-reply",
				orgId: "org",
				interactionId: request!.id,
				expectedVersion: request!.version,
				responder: { type: "tedi", id: "verifier" },
				responseKind: "answer",
				body: "The lease fixture in the Work tests covers it.",
				resolvesRequest: true,
				now: "2026-10-01T00:02:00.000Z",
			});
			expect(await getWorkRunBlockWait(db, "org", "work", at)).toBeNull();
		},
	);

	it.each([
		["capability", { kind: "capability", capability: "cloudflare:d1 write" }],
		[
			"proposed dependency",
			{ kind: "work", workItemId: "00000000-0000-4000-8000-0000000000d1" },
		],
	] as const)(
		"sends a held %s review once a delegate exists",
		async (_name, blocked) => {
			const { db, sqlite } = await fixture();
			const at = "2026-10-01T00:01:00.000Z";
			await db.update(workItems).set({
				accountableOwnerType: "user",
				accountableOwnerId: "owner",
				acceptanceContract: { version: 1, doneLooksLike: "Deliver evidence" },
				metadata: { onlyExecutor: "agent" },
			});
			await db.insert(workItems).values({
				id: "00000000-0000-4000-8000-0000000000d1",
				orgId: "org",
				projectId: "area",
				title: "Proposed dependency",
				disposition: "proposed",
				admissionSpecRevision: "dependency",
				createdAt: start,
			});
			await db
				.update(workAttempts)
				.set({ metadata: { lane: true }, version: 2 });
			await settleWorkItemAttempt(db, {
				...caller,
				outcome: "cancelled",
				settledAt: at,
				metadata: {
					laneResult: {
						outcome: "blocked",
						workItemId: "work",
						workVersion: 1,
						contractVersion: 1,
						outcomeText: "Deliver evidence",
						blocked,
					},
				},
			});
			expect(await db.select().from(workInteractions)).toEqual([]);
			sqlite.exec(`INSERT INTO tedis (id, organization_id, owner_user_id, name, slug, status)
				VALUES ('verifier', 'org', 'owner', 'Verifier', 'verifier', 'active')`);
			expect(await reconcileUnassignedRunQuestions(db, "org", at)).toBe(1);
			const [request, ...others] = await db.select().from(workInteractions);
			expect(others).toEqual([]);
			expect(request).toMatchObject({
				kind: "handoff",
				targetType: "tedi",
				targetId: "verifier",
			});
			const [work] = await db
				.select({ metadata: workItems.metadata })
				.from(workItems)
				.where(eq(workItems.id, "work"));
			expect(work?.metadata?.runBlock).toMatchObject({
				interactionId: request!.id,
			});
		},
	);

	it("asks a tedi-owned Work's human for an owner-only blocker", async () => {
		const { db, sqlite } = await fixture();
		const at = "2026-10-01T00:01:00.000Z";
		sqlite.exec(`INSERT INTO tedis (id, organization_id, owner_user_id, name, slug, status)
			VALUES ('steward', 'org', 'owner', 'Steward', 'steward', 'active')`);
		await db.update(workItems).set({
			accountableOwnerType: "tedi",
			accountableOwnerId: "steward",
			acceptanceContract: { version: 1, doneLooksLike: "Deliver evidence" },
		});
		await db.update(workAttempts).set({ metadata: { lane: true }, version: 2 });
		await settleWorkItemAttempt(db, {
			...caller,
			outcome: "cancelled",
			settledAt: at,
			metadata: {
				laneResult: {
					outcome: "blocked",
					workItemId: "work",
					workVersion: 1,
					contractVersion: 1,
					outcomeText: "Deliver evidence",
					blocked: {
						kind: "person",
						question: "Can you approve the invoice payment?",
					},
				},
			},
		});
		expect(await db.select().from(workInteractions)).toMatchObject([
			{ targetType: "user", targetId: "owner", kind: "question" },
		]);
	});

	it("moves an open owner question that is not owner-only to the delegate", async () => {
		const { db, sqlite } = await fixture();
		const at = "2026-10-01T00:01:00.000Z";
		await db.update(workItems).set({
			accountableOwnerType: "user",
			accountableOwnerId: "owner",
			metadata: {
				runBlock: {
					kind: "person",
					question: "Which deployment strategy should we use for config?",
					detail: "Waiting for the owner's answer",
					version: 1,
					interactionId: "owner-copy",
					startedAt: start,
					settledAt: at,
				},
			},
		});
		await db.insert(workInteractions).values({
			id: "owner-copy",
			orgId: "org",
			workItemId: "work",
			kind: "question",
			subject: "Answer needed for Work",
			prompt: "Which deployment strategy should we use for config?",
			creatorType: "system",
			creatorId: "tedix",
			targetType: "user",
			targetId: "owner",
			createdAt: at,
			metadata: { source: "work-run-block" },
		});
		expect(await rerouteOwnerRunQuestions(db, "org", at)).toBe(0);
		sqlite.exec(`INSERT INTO tedis (id, organization_id, owner_user_id, name, slug, status)
			VALUES ('verifier', 'org', 'owner', 'Verifier', 'verifier', 'active')`);
		const counts = await Promise.all([
			rerouteOwnerRunQuestions(db, "org", at),
			rerouteOwnerRunQuestions(db, "org", at),
		]);
		expect(counts.sort()).toEqual([0, 1]);
		const rows = await db.select().from(workInteractions);
		expect(rows).toHaveLength(2);
		expect(rows.find((row) => row.id === "owner-copy")).toMatchObject({
			status: "cancelled",
		});
		const moved = rows.find((row) => row.id !== "owner-copy")!;
		expect(moved).toMatchObject({
			status: "open",
			targetType: "tedi",
			targetId: "verifier",
			metadata: {
				triage: { answerer: "delegate", reroutedFrom: "owner-copy" },
			},
		});
		expect(await db.select().from(workInteractionResponses)).toEqual([]);
		await respondToWorkInteraction(db, {
			id: "verifier-reply",
			orgId: "org",
			interactionId: moved.id,
			expectedVersion: moved.version,
			responder: { type: "tedi", id: "verifier" },
			responseKind: "answer",
			body: "Use the staged rollout described in the runbook.",
			resolvesRequest: true,
			now: "2026-10-01T00:02:00.000Z",
		});
		expect(await getWorkRunBlockWait(db, "org", "work", at)).toBeNull();
	});

	it.each(["unread", "delivered", "applied", "failed"])(
		"accounts for a %s follow-up when settlement wins the race with another turn",
		async (state) => {
			const { db } = await fixture();
			const at = "2026-10-01T00:01:00.000Z";
			await appendWorkAttemptSteps(db, {
				...caller,
				steps: [
					{ seq: 7, at: Date.parse(at), kind: "message", text: "Final answer" },
				],
				at,
			});
			const message = await sendWorkAttemptMessage(db, {
				orgId: caller.orgId,
				workItemId: caller.workItemId,
				kind: "follow_up",
				body: "Also check pricing",
				sender: { type: "user", id: "owner" },
				at,
			});
			expect(message).not.toBeNull();
			if (state !== "unread")
				await appendWorkAttemptSteps(db, {
					...caller,
					steps: [],
					...(state === "applied" ? { appliedMessageIds: [message!.id] } : {}),
					at,
				});
			await settleWorkItemAttempt(db, {
				...caller,
				outcome: state === "failed" ? "failed" : "succeeded",
				settledAt: at,
			});
			const log = await listWorkAttemptSteps(db, {
				orgId: caller.orgId,
				workItemId: caller.workItemId,
				at,
			});
			expect(log.live).toBe(false);
			expect(log.steps.map((step) => [step.seq, step.kind, step.text])).toEqual(
				[
					[7, "message", "Final answer"],
					...(state === "applied"
						? []
						: [
								[
									8,
									"error",
									"Follow-up not applied: the run ended before another turn could start.",
								],
							]),
				],
			);
			expect(log.messages[0]?.appliedAt !== null).toBe(state === "applied");
			expect(
				await sendWorkAttemptMessage(db, {
					orgId: caller.orgId,
					workItemId: caller.workItemId,
					kind: "follow_up",
					body: "Too late",
					sender: { type: "user", id: "owner" },
					at,
				}),
			).toBeNull();
		},
	);

	it.each(["at expiry", "after expiry", "superseded", "wrong session"])(
		"rejects heartbeat, settle and complete: %s",
		async (scenario) => {
			const { db, sqlite } = await fixture();
			let at = scenario === "at expiry" ? expiry : "2026-10-01T00:05:00.001Z";
			if (scenario === "superseded") {
				at = start;
				// Also exercise the fence if historical data retained an active predecessor.
				sqlite.exec("DROP INDEX uniq_work_attempt_active");
				await db.insert(workAttempts).values({
					id: "successor",
					orgId: "org",
					workItemId: "work",
					executorType: "external_agent",
					executorId: "other",
					executorSessionId: "other-session",
					externalSessionKey: "codex:other",
					runtimeState: "running",
					attemptNumber: 2,
					startedAt: at,
					heartbeatAt: at,
					expiresAt: expiry,
				});
			}
			const input =
				scenario === "wrong session"
					? { ...caller, sessionId: "other" }
					: caller;
			if (scenario === "wrong session") at = start;
			const before = await db.select().from(workAttempts);
			const resources = await db.select().from(workResourceReservations);
			const budgets = await db.select().from(workBudgetReservations);
			await expect(
				heartbeatWorkItemAttempt(db, {
					...input,
					heartbeatAt: at,
					leaseTtlMs: 300_000,
				}),
			).rejects.toMatchObject({ code: "STALE_ATTEMPT" });
			await expect(
				settleWorkItemAttempt(db, {
					...input,
					settledAt: at,
					outcome: "succeeded",
				}),
			).rejects.toMatchObject({ code: "STALE_ATTEMPT" });
			await expect(
				completeWorkItem(db, {
					orgId: "org",
					workItemId: "work",
					actor: {
						type: "external_agent",
						id: "agent",
						sessionId: input.sessionId,
					},
					completedAt: at,
				}),
			).rejects.toMatchObject({ code: "NOT_READY" });
			expect(await db.select().from(workAttempts)).toEqual(before);
			expect(await db.select().from(workResourceReservations)).toEqual(
				resources,
			);
			expect(await db.select().from(workBudgetReservations)).toEqual(budgets);
			expect(await db.select().from(workEvents)).toEqual([]);
			expect((await db.select().from(workItems))[0]?.disposition).toBe(
				"accepted",
			);
		},
	);
	it("settles inaccessible verification as finished without authorizing completion", async () => {
		const { db, sqlite } = await fixture();
		sqlite.exec(
			"UPDATE work_attempts SET attempt_number = 2, version = version + 1 WHERE id = 'attempt'",
		);
		await db.insert(workAttempts).values({
			id: "earlier",
			orgId: "org",
			workItemId: "work",
			executorType: "tedi",
			executorId: "owner",
			attemptNumber: 1,
			startedAt: "2026-09-30T23:00:00.000Z",
			heartbeatAt: start,
			finishedAt: start,
			runtimeState: "expired",
			outcome: "expired",
		});
		const settled = await settleWorkItemAttempt(db, {
			...caller,
			settledAt: "2026-10-01T00:01:00.000Z",
			outcome: "landed_unverified",
			metadata: {
				runnerMetrics: {
					tokensIn: null,
					tokensOut: null,
					firstAdmittedAt: start,
					admissionCount: 99,
					executorId: "spoof",
				},
			},
		});
		expect(settled.attempt).toMatchObject({
			runtimeState: "finished",
			outcome: "landed_unverified",
			finishedAt: "2026-10-01T00:01:00.000Z",
			metadata: {
				runnerMetrics: {
					tokensIn: null,
					tokensOut: null,
					executorId: "agent",
					executorType: "external_agent",
					firstAdmittedAt: "2026-09-30T23:00:00.000Z",
					admissionCount: 2,
					wallTimeMs: 3_660_000,
				},
			},
		});
		expect((await db.select().from(workResourceReservations))[0]?.state).toBe(
			"released",
		);
		expect(
			(await db.select().from(workBudgetReservations))[0]?.consumedMicros,
		).toBe(1000);
		await expect(
			completeWorkItem(db, {
				orgId: "org",
				workItemId: "work",
				actor: { type: "external_agent", id: "agent", sessionId: "session" },
				completedAt: "2026-10-01T00:02:00.000Z",
			}),
		).rejects.toThrow();
		expect((await db.select().from(workItems))[0]?.disposition).toBe(
			"accepted",
		);
	});
	it.each(["runner", "sweeper"])(
		"keeps the last fenced runner sample on %s expiry",
		async (path) => {
			const { db } = await fixture();
			const runnerSample = {
				modelId: "test-model",
				usage: { input: 120, output: 45, cached: 30, reasoning: 15 },
				wallTimeMs: 180_000,
			};
			const heartbeat = {
				...caller,
				heartbeatAt: "2026-10-01T00:03:00.000Z",
				leaseTtlMs: 300_000,
				runnerSample,
			};
			await heartbeatWorkItemAttempt(db, heartbeat);
			await heartbeatWorkItemAttempt(db, {
				...heartbeat,
				heartbeatAt: "2026-10-01T00:04:00.000Z",
				runnerSample: { ...runnerSample, usage: null, wallTimeMs: 240_000 },
			});
			if (path === "runner") {
				await settleWorkItemAttempt(db, {
					...caller,
					settledAt: "2026-10-01T00:08:00.000Z",
					outcome: "expired",
					metadata: { runnerMetrics: { modelId: null, usage: null } },
				});
			} else {
				const swept = await sweepElapsedWorkAttempts(db, {
					now: "2026-10-01T00:09:00.000Z",
				});
				expect(swept.expired).toBe(1);
			}
			await expect(
				heartbeatWorkItemAttempt(db, {
					...heartbeat,
					heartbeatAt: "2026-10-01T00:10:00.000Z",
					runnerSample: { ...runnerSample, modelId: "late-model" },
				}),
			).rejects.toMatchObject({ code: "STALE_ATTEMPT" });
			const { data } = await listWorkItemAttempts(db, {
				orgId: "org",
				workItemId: "work",
			});
			expect(data[0]).toMatchObject({
				outcome: "expired",
				metadata: {
					runnerMetrics: {
						modelId: runnerSample.modelId,
						usage: runnerSample.usage,
						tokensIn: 120,
						tokensOut: 45,
						wallTimeMs: path === "runner" ? 480_000 : 180_000,
					},
				},
			});
		},
	);
	it("renews and settles a live Attempt, then completes after its lease deadline", async () => {
		const { db } = await fixture();
		await db.update(projects).set({ metadata: {} });
		const renewed = await heartbeatWorkItemAttempt(db, {
			...caller,
			heartbeatAt: "2026-10-01T00:04:00.000Z",
			leaseTtlMs: 300_000,
		});
		expect(renewed.expiresAt).toBe("2026-10-01T00:09:00.000Z");
		const settled = await settleWorkItemAttempt(db, {
			...caller,
			settledAt: "2026-10-01T00:08:00.000Z",
			outcome: "succeeded",
		});
		expect(settled.attempt.outcome).toBe("succeeded");
		expect(
			(await db.select().from(workEvents)).find(
				(event) => event.eventType === "work.completed",
			)?.payload.verification,
		).toEqual({ method: "none", evidenceRefs: [] });
		expect(
			(
				await completeWorkItem(db, {
					orgId: "org",
					workItemId: "work",
					actor: { type: "external_agent", id: "agent", sessionId: "session" },
					completedAt: "2026-10-01T00:10:00.000Z",
				})
			).disposition,
		).toBe("completed");
	});
	it("atomically corrects a design classification only for the fenced implementation attempt", async () => {
		const { db, sqlite } = await fixture();
		sqlite.exec(`
			UPDATE work_items SET work_kind='design' WHERE id='work';
			UPDATE work_attempts SET runtime_state='finished', outcome='succeeded',
				finished_at='2026-10-01T00:01:00.000Z', version=version+1 WHERE id='attempt';
		`);
		const [before] = await db.select().from(workItems);
		const params = {
			orgId: "org",
			workItemId: "work",
			actor: {
				type: "external_agent" as const,
				id: "agent",
				sessionId: "session",
			},
			expectedWorkItemVersion: before!.version,
			completedAt: "2026-10-01T00:02:00.000Z",
		};
		await expect(
			completeWorkItem(db, {
				...params,
				reclassifiedImplementationAttemptId: "different",
			}),
		).rejects.toThrow();
		expect((await db.select().from(workItems))[0]).toMatchObject({
			workKind: "design",
			disposition: "accepted",
		});
		await expect(
			completeWorkItem(db, {
				...params,
				reclassifiedImplementationAttemptId: "attempt",
			}),
		).resolves.toMatchObject({ workKind: "coding", disposition: "completed" });
	});
	it("refuses completion from a success recorded after the lease expired", async () => {
		const { db, sqlite } = await fixture();
		sqlite
			.prepare(
				"UPDATE work_attempts SET runtime_state='finished',outcome='succeeded',finished_at=?,version=version+1 WHERE id='attempt'",
			)
			.run(expiry);
		await expect(
			completeWorkItem(db, {
				orgId: "org",
				workItemId: "work",
				actor: { type: "external_agent", id: "agent", sessionId: "session" },
				completedAt: "2026-10-01T00:10:00.000Z",
			}),
		).rejects.toMatchObject({ code: "NOT_READY" });
	});
	it("refuses completion by the session of an older succeeded Attempt", async () => {
		const { db } = await fixture();
		await settleWorkItemAttempt(db, {
			...caller,
			settledAt: "2026-10-01T00:01:00.000Z",
			outcome: "succeeded",
		});
		await db.insert(workAttempts).values({
			id: "successor",
			orgId: "org",
			workItemId: "work",
			executorType: "external_agent",
			executorId: "other",
			executorSessionId: "other-session",
			externalSessionKey: "codex:other",
			runtimeState: "expired",
			outcome: "expired",
			attemptNumber: 2,
			startedAt: start,
			heartbeatAt: start,
			expiresAt: expiry,
			finishedAt: expiry,
		});
		await expect(
			completeWorkItem(db, {
				orgId: "org",
				workItemId: "work",
				actor: { type: "external_agent", id: "agent", sessionId: "session" },
				completedAt: "2026-10-01T00:10:00.000Z",
			}),
		).rejects.toMatchObject({ code: "NOT_READY" });
	});
});
