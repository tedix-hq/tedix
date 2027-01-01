import { eq } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { machineAttemptWorkspace } from "@tedix/api-contract/schemas/machine-grants";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { pendingCheckHelp, recordCheckHelpDelivery } from "./check-help";
import { addWorkItemComment } from "./comments";
import { readSavedCloudPush } from "./cloud-push-handoff";
import { getWorkItemById } from "./work-item-reads";
import { updateWorkItemSpecification } from "./work-item-specification";
import { handInExpiredAttempt } from "./expired-attempt-hand-in";
import {
	hasWorkAttemptReadGrant,
	replaceWorkAdmissionSpecification,
} from "./admission-specifications";
import { prepareWorkAdmission } from "./admission-record";
import { heartbeatWorkItemAttempt } from "./attempt-heartbeat";
import { settleWorkItemAttempt } from "./attempt-settlement";
import { startWorkItemAttempt } from "./attempts";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { sweepElapsedWorkAttempts } from "@tedix/db/queries/work-items/attempt-expiry";
import { completeWorkItem } from "./work-item-complete";
import { readWorkItemReadiness } from "./readiness";
import { respondToWorkInteraction } from "./interaction-responses";
import { submitWorkItemEvidence } from "./evidence";
import { getWorkRunBlockWait } from "./run-block-waits";
import {
	listOpenLiveReviewCommits,
	listOpenWorkDeployBlockCommits,
	liveReviewReceiptOf,
	recordLiveReviewRevision,
	releaseWorkDeployBlocks,
} from "./deploy-blocks";
import {
	reconcileUnassignedRunQuestions,
	rerouteOwnerRunQuestions,
} from "./run-question-routing";
import {
	capabilityQuestion,
	groupCapabilityPrerequisites,
} from "./capability-questions";
import {
	completeLandedWork,
	completeWorkWaitingOnUnrequiredChecks,
} from "./production-verification-closeout";
import {
	decideEscalatedWorkReview,
	recordOverdueWorkReviews,
	sendBackWorkHandIn,
	settleWaitingCheck,
} from "./hand-in";
import { changePendingWorkReviewPolicy } from "@tedix/db/queries/work-items/work-review-policy";
import { completeCheckedWork } from "@tedix/db/queries/work-items/landed-work-close";
import { appendWorkAttemptSteps } from "./attempt-step-writes";
import { listWorkAttemptSteps } from "./attempt-step-reads";
import { sendWorkAttemptMessage } from "./attempt-messages";
import {
	auditEvents,
	auditDeliveryOutbox,
} from "../../schema-pg/tables/access";
import {
	kernelConversations,
	kernelRuntimeRuns,
} from "../../schema-pg/tables/kernel";
import { tediApprovalRequests } from "../../schema-pg/tables/tedis";
import { resolveApprovalRequest } from "../approvals/resolve";
import { kernelConversationRowId } from "../kernel-conversations/row-id";
import { recordKernelConversationArchived } from "../kernel-conversations/writes";
import { withdrawEndedChatApprovals } from "../owner-tool-approvals/pending";
import {
	projects,
	workAdmissions,
	workAttemptMessages,
	workAttempts,
	workBudgetEnvelopes,
	workBudgetReservations,
	workEvents,
	workEvidence,
	workItemComments,
	workItemRelations,
	workItems,
	workResourcePools,
	workResourceRequirements,
	workResourceReservations,
} from "../../schema-pg/tables/work";
import {
	workInteractionResponses,
	workInteractions,
} from "../../schema-pg/tables/work-interactions";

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
const agentCompletion = {
	orgId: "org",
	workItemId: "work",
	actor: { type: "external_agent" as const, id: "agent", sessionId: "session" },
};
function laneResult(outcome: string, extra: Record<string, JsonValue> = {}) {
	return {
		laneResult: {
			outcome,
			workItemId: "work",
			workVersion: 1,
			contractVersion: 1,
			outcomeText: "Deliver evidence",
			...extra,
		},
	};
}
function verdictMetadata(result: Record<string, JsonValue>) {
	return {
		laneResult: { outcome: "review_verdict", ...result },
	} as Record<string, JsonValue>;
}
const agentIdentity = {
	executorType: "external_agent" as const,
	executorId: "agent",
	executorSessionId: "session",
	externalSessionKey: "codex:session",
};
const lease = { orgId: "org", workItemId: "work", expiresAt: expiry };
const seedAgents = `INSERT INTO external_agent_principals (id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES ('agent','org','agent','Agent','active','api_key','key','user','person');
		INSERT INTO external_agent_sessions (id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,status,started_at,last_seen_at) VALUES ('session','org','agent','codex:session','codex','1','openai','m','1','attested','active','${start}','${start}'),
			('other-session','org','agent','codex:other','codex','1','openai','m','1','attested','active','${start}','${start}');`;
async function fixture(harness: "codex" | "tedi" = "codex") {
	const { db, engine, close } = await createMigratedPostgres();
	const identity = {
		...agentIdentity,
		externalSessionKey: `${harness}:session`,
	};
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,slug,name) VALUES ('org','org','Example');
		INSERT INTO users (id,email) VALUES ('owner','owner@example.test'), ('peer','peer@example.test');
		INSERT INTO organization_members (id,organization_id,user_id,email,role,status)
		VALUES ('member','org','owner','owner@example.test','owner','active');
		${seedAgents.replaceAll("codex", harness)}
	`);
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
		...lease,
		...identity,
		id: "admission",
		workItemVersion: 1,
		admissionSpecRevision: "original",
		decision: "admitted",
		decidedAt: start,
		createdAt: start,
	});
	const held = { ...lease, admissionId: "admission", reservedAt: start };
	await db.insert(workResourcePools).values({
		id: "pool",
		orgId: "org",
		resourceKey: "executor",
		allocationMode: "exclusive",
		capacity: 1,
		createdAt: start,
	});
	await db.insert(workResourceRequirements).values({
		orgId: "org",
		workItemId: "work",
		resourceKey: "executor",
		quantity: 1,
		createdAt: start,
		updatedAt: start,
	});
	await db.insert(workBudgetEnvelopes).values({
		id: "envelope",
		orgId: "org",
		scopeType: "work_item",
		scopeId: "work",
		limitMicros: 1000,
		reservationMicros: 1000,
		createdAt: start,
	});
	await db.insert(workResourceReservations).values({
		...held,
		id: "resource",
		poolId: "pool",
		poolVersion: 1,
		resourceKey: "executor",
		quantity: 1,
	});
	await db.insert(workBudgetReservations).values({
		...held,
		id: "budget",
		envelopeId: "envelope",
		envelopeVersion: 1,
		amountMicros: 1000,
	});
	await db.insert(workAttempts).values({
		...lease,
		...identity,
		id: "attempt",
		admissionId: "admission",
		runtimeState: "running",
		attemptNumber: 1,
		startedAt: start,
		heartbeatAt: start,
	});

	return { db, engine };
}
type Db = Awaited<ReturnType<typeof fixture>>["db"];
type Engine = Awaited<ReturnType<typeof fixture>>["engine"];
/** Seeds rows the admission and reservation guards would refuse today. */
async function unguarded(engine: Engine, seed: () => Promise<unknown>) {
	await engine.exec("SET session_replication_role = replica");
	try {
		await seed();
	} finally {
		await engine.exec("SET session_replication_role = origin");
	}
}
const at = "2026-10-01T00:01:00.000Z";
const afterHandIn = "2026-10-01T00:02:00.000Z";
const overdue = "2026-10-03T00:00:00.000Z";
const owner = { type: "user" as const, id: "owner" };
const accountableOwner = {
	accountableOwnerType: owner.type,
	accountableOwnerId: owner.id,
};

async function readWork(db: Db, id: string) {
	return (await db.select().from(workItems).where(eq(workItems.id, id)))[0]!;
}
async function commentBodies(db: Db, workItemId: string) {
	const rows = await db
		.select({ body: workItemComments.body })
		.from(workItemComments)
		.where(eq(workItemComments.workItemId, workItemId));
	return rows.map(({ body }) => body);
}
function workRow(
	id: string,
	overrides: Partial<typeof workItems.$inferInsert> = {},
): typeof workItems.$inferInsert {
	return {
		id,
		orgId: "org",
		title: id,
		disposition: "accepted",
		admissionSpecRevision: `${id}-revision`,
		createdAt: start,
		...overrides,
	};
}
function attemptRow(
	id: string,
	workItemId: string,
	overrides: Partial<typeof workAttempts.$inferInsert> = {},
): typeof workAttempts.$inferInsert {
	return {
		id,
		orgId: "org",
		workItemId,
		executorType: "tedi",
		executorId: "checker",
		runtimeState: "running",
		attemptNumber: 1,
		startedAt: at,
		heartbeatAt: at,
		expiresAt: expiry,
		...overrides,
	};
}
it("only auto-completes a tedi answer when the requested text stayed the same", async () => {
	const { db, engine } = await fixture();
	await addTedi(engine, "checker");
	const cases = [
		{ id: "unchanged", edits: {}, held: false },
		{
			id: "planning",
			edits: {
				priority: "high",
				dueDate: expiry,
				accountableOwnerType: "user",
				accountableOwnerId: "person",
			},
			held: false,
		},
		{ id: "title", edits: { title: "Name one tree and one bird" }, held: true },
		{ id: "description", edits: { description: "Include a bird" }, held: true },
		{
			id: "done-when",
			edits: { doneLooksLike: "Names a tree and a bird" },
			held: true,
		},
		{
			id: "expired",
			edits: { title: "Name one tree and one bird" },
			held: true,
			expired: true,
		},
	] as const;
	for (const test of cases) {
		const workItemId = `task-text-${test.id}`;
		const attemptId = `${workItemId}-attempt`;
		const admissionId = `${workItemId}-admission`;
		await db.insert(workItems).values(
			workRow(workItemId, {
				title: "Name one tree",
				workKind: "operations",
				reviewPolicy: "none",
				acceptanceContract: { version: 1, doneLooksLike: "Names a tree" },
			}),
		);
		const executor = { type: "tedi", id: "checker" } as const;
		await db.insert(workAdmissions).values({
			...lease,
			id: admissionId,
			workItemId,
			workItemVersion: 1,
			admissionSpecRevision: `${workItemId}-revision`,
			executorType: executor.type,
			executorId: executor.id,
			decision: "admitted",
			decidedAt: start,
			createdAt: start,
		});
		const [attempt] = await db
			.insert(workAttempts)
			.values(
				attemptRow(attemptId, workItemId, {
					admissionId,
					runId: `${workItemId}-run`,
					startedAt: start,
					...("expired" in test
						? {
								runtimeState: "expired",
								outcome: "expired",
								finishedAt: expiry,
							}
						: {}),
				}),
			)
			.returning();
		if (Object.keys(test.edits).length > 0)
			await updateWorkItemSpecification(db, {
				...test.edits,
				orgId: "org",
				workItemId,
				actor: { type: "user", id: "person" },
				updatedAt: at,
			});
		if ("expired" in test) {
			const item = await handInExpiredAttempt(db, {
				attempt: attempt!,
				at: expiry,
			});
			expect(item.disposition, test.id).toBe("accepted");
		} else {
			const settled = await settleWorkItemAttempt(db, {
				orgId: "org",
				workItemId,
				attemptId,
				executor,
				outcome: "succeeded",
				summary: "Oak.",
				settledAt: at,
			});
			expect(settled.workItem.disposition, test.id).toBe(
				test.held ? "accepted" : "completed",
			);
			expect(settled.attempt.outcome).toBe("succeeded");
			expect(settled.attempt.summary).toBe("Oak.");
			expect(settled.attempt.metadata.answerForEarlierTaskText).toBe(
				test.held ? true : undefined,
			);
		}
	}
});

it("does not hand in Work whose commit is only saved", async () => {
	const { db, engine } = await fixture();
	await addTedi(engine, "checker");
	const workItemId = "saved-only-work";
	await db.insert(workItems).values(
		workRow(workItemId, {
			workKind: "coding",
			executorType: "tedi",
			executorId: "tedi",
		}),
	);
	await db.insert(workAdmissions).values({
		...lease,
		workItemId,
		id: "saved-only-admission",
		workItemVersion: 1,
		admissionSpecRevision: `${workItemId}-revision`,
		executorType: "tedi",
		executorId: "checker",
		decision: "admitted",
		decidedAt: start,
		createdAt: start,
	});
	await db.insert(workAttempts).values(
		attemptRow("saved-only", workItemId, {
			admissionId: "saved-only-admission",
		}),
	);
	await db.insert(workItemComments).values({
		orgId: "org",
		workItemId,
		authorType: "tedi",
		authorId: "checker",
		body: "Saved bundle",
		createdAt: at,
		id: "saved-only-part",
		metadata: {
			source: "refused-cloud-push",
			cloudHandoff: { attemptId: "saved-only" },
		},
	});
	const settled = await settleWorkItemAttempt(db, {
		orgId: "org",
		workItemId,
		attemptId: "saved-only",
		executor: { type: "tedi", id: "checker" },
		outcome: "succeeded",
		settledAt: at,
	});
	expect(settled.workItem).toMatchObject({
		disposition: "accepted",
		handedInAt: null,
		completedAt: null,
	});
});

it("queues a complete cloud bundle only as the cloud Attempt releases the Work", async () => {
	const { db, engine } = await fixture();
	await addTedi(engine, "checker");
	const workItemId = "cloud-work";
	const attemptId = "eaf3c4b0-1c96-4adc-9674-d95095dcf9d1";
	const admissionId = "cloud-admission";
	const commitSha = "a".repeat(40);
	const baseSha = "b".repeat(40);
	await db.insert(workItems).values(
		workRow(workItemId, {
			workKind: "coding",
			executorType: "tedi",
			executorId: "checker",
		}),
	);
	await db.insert(workAdmissions).values({
		...lease,
		workItemId,
		id: admissionId,
		workItemVersion: 1,
		admissionSpecRevision: `${workItemId}-revision`,
		executorType: "tedi",
		executorId: "checker",
		decision: "admitted",
		decidedAt: start,
		createdAt: start,
	});
	const [attempt] = await db
		.insert(workAttempts)
		.values(attemptRow(attemptId, workItemId, { admissionId }))
		.returning();
	const item = (await getWorkItemById(db, workItemId, "org"))!;
	const scope = {
		orgId: "org",
		workItemId,
		authorType: "tedi" as const,
		authorId: "checker",
		body: "Saved bundle",
		createdAt: at,
	};
	const writePart = (part: number) =>
		db.insert(workItemComments).values({
			...scope,
			id: `refused-push:${workItemId}:${attemptId}:${commitSha}:${part - 1}`,
			metadata: {
				source: "refused-cloud-push",
				commitSha,
				part,
				parts: 2,
				cloudHandoff: { attemptId, baseSha },
			},
		});
	await writePart(1);
	expect(await readSavedCloudPush(db, item, attempt!)).toBeUndefined();
	await writePart(2);
	const handoff = await readSavedCloudPush(db, item, attempt!);
	expect(handoff).toEqual({
		attemptId,
		workVersion: 1,
		commitSha,
		baseSha,
		parts: 2,
	});
	// Work already queued for a local runner hands over; another tedi's does not.
	const queued = {
		executorType: "external_agent" as const,
		executorId: "codex",
	};
	expect(
		await readSavedCloudPush(db, { ...item, ...queued }, attempt!),
	).toEqual(handoff);
	expect(
		await readSavedCloudPush(db, { ...item, executorId: "other" }, attempt!),
	).toBeUndefined();
	expect(
		await readSavedCloudPush(db, { ...item, executorId: "tedi" }, attempt!),
	).toEqual(handoff);
	const settle = {
		orgId: "org",
		workItemId,
		attemptId,
		executor: { type: "tedi" as const, id: "checker" },
		outcome: "cancelled" as const,
		settledAt: at,
		cloudPushHandoff: handoff,
	};
	await expect(
		settleWorkItemAttempt(db, {
			...settle,
			cloudPushHandoff: { ...handoff!, workVersion: 2 },
		}),
	).rejects.toThrow("no longer authoritative");
	expect(await getWorkItemById(db, workItemId, "org")).toMatchObject({
		executorType: "tedi",
	});
	const settled = await settleWorkItemAttempt(db, settle);
	expect(settled.attempt).toMatchObject({
		outcome: "cancelled",
		metadata: { cloudPushHandoff: handoff },
	});
	expect(settled.workItem).toMatchObject({
		version: 1,
		disposition: "accepted",
		executorType: "external_agent",
		executorId: "any-local",
		dispatchState: "ready",
		metadata: {
			cloudPushHandoff: handoff,
			laneDispatch: { repository: "tedix-hq/tedix" },
		},
	});
});

function landedAttemptRow(id: string, workItemId: string) {
	return attemptRow(id, workItemId, {
		...agentIdentity,
		runtimeState: "finished",
		outcome: "landed_unverified",
		startedAt: start,
		heartbeatAt: start,
		finishedAt: start,
		metadata: { settlement: { mode: "commit", commitShas: ["a".repeat(40)] } },
	});
}
function insertProof(db: Db) {
	return db.insert(workEvidence).values({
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
}
async function readiness(db: Db, workItemId: string, derivedAt: string) {
	return (
		await readWorkItemReadiness(db, { orgId: "org", workItemId, derivedAt })
	)?.readiness;
}
function answer(
	db: Db,
	request: { id: string; version: number },
	responder: Parameters<typeof respondToWorkInteraction>[1]["responder"],
) {
	return respondToWorkInteraction(db, {
		id: `${request.id}-answer`,
		orgId: "org",
		interactionId: request.id,
		expectedVersion: request.version,
		responder,
		responseKind: "answer",
		body: "Answered with evidence.",
		resolvesRequest: true,
		now: "2026-10-01T00:05:00.000Z",
	});
}
function addTedi(engine: Engine, id: string) {
	return engine.exec(`INSERT INTO tedis (id, organization_id, owner_user_id, name, slug, status)
		VALUES ('${id}', 'org', 'owner', '${id}', '${id}', 'active')`);
}
const leadId = "11111111-1111-4111-8111-111111111111";
/** The owner's lead agent answers engineering questions for them. */
async function addLead(engine: Engine) {
	await engine.exec(`INSERT INTO external_agent_principals
		(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
		VALUES ('${leadId}','org','lead','Lead','active','api_key','lead-key','user','owner');
		UPDATE organizations SET metadata='{"delegatedApprovals":{"enabled":false,"leadAgents":{"owner":"${leadId}"}}}' WHERE id='org'`);
}
function handIn(
	db: Db,
	outcome: "succeeded" | "landed_unverified" = "succeeded",
) {
	return settleWorkItemAttempt(db, { ...caller, outcome, settledAt: at });
}
async function addDependent(db: Db) {
	await db
		.insert(workItems)
		.values(workRow("dependent", { projectId: "area", riskLevel: "low" }));
	await db.insert(workItemRelations).values({
		id: "dependent-edge",
		orgId: "org",
		fromWorkItemId: "work",
		toWorkItemId: "dependent",
		relationType: "blocks",
		createdAt: start,
	});
}
async function settleBlockedLane(
	db: Db,
	blocked: Record<string, JsonValue>,
	work: Partial<typeof workItems.$inferInsert> = {},
) {
	await db.update(workItems).set({
		...accountableOwner,
		acceptanceContract: { version: 1, doneLooksLike: "Deliver evidence" },
		...work,
	});
	await db.update(workAttempts).set({ metadata: { lane: true }, version: 2 });
	return settleWorkItemAttempt(db, {
		...caller,
		outcome: "cancelled",
		settledAt: at,
		metadata: laneResult("blocked", { blocked }),
	});
}

it("limits resource reads to the approved targets on the live admitted revision and session", async () => {
	const { db } = await fixture();
	const skill = { kind: "skill" as const, id: "skill" };
	const run = { kind: "skill_run" as const, id: "run" };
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
	for (const denied of [
		{ resource: { ...skill, kind: "workspace" as const } },
		{ sessionId: "other-session" },
		{ orgId: "other-org" },
		{ now: expiry },
	])
		expect(await hasWorkAttemptReadGrant(db, { ...request, ...denied })).toBe(
			false,
		);

	await replaceWorkAdmissionSpecification(db, {
		orgId: caller.orgId,
		workItemId: caller.workItemId,
		expectedWorkItemVersion: 1,
		expectedAdmissionSpecRevision: "original",
		specification: {
			resources: [{ resourceKey: "executor", quantity: 1 }],
			budget: { limitMicros: 1000, reservationMicros: 1000 },
			readGrants: [skill],
		},
		now: start,
	});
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
			completion: { actor: agentCompletion.actor, expectedWorkItemVersion: 3 },
			metadata: laneResult("completed"),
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
	await db.update(workItems).set(accountableOwner);
	const note = (
		id: string,
		extra: Partial<Parameters<typeof addWorkItemComment>[1]> = {},
	) =>
		addWorkItemComment(db, {
			id,
			orgId: "org",
			workItemId: "work",
			authorType: "user",
			authorId: "owner",
			body: id,
			createdAt: at,
			recordActivity: true,
			...extra,
		});
	const opened = async () => [
		(await db.select().from(workInteractions)).length,
		(await db.select().from(workAttemptMessages)).length,
	];
	await note("peer-note", {
		authorId: "peer",
		recordActivity: false,
		opensOwnerUpdate: true,
	});
	expect(await opened()).toEqual([0, 0]);
	await note("owner-update", { opensOwnerUpdate: true });
	const requests = await db.select().from(workInteractions);
	const [request] = requests;
	expect(await opened()).toEqual([1, 1]);
	expect((await db.select().from(workAttempts))[0]).toMatchObject({
		version: 2,
		expiresAt: expiry,
		heartbeatAt: start,
	});
	expect(request).toMatchObject({
		id: "owner-update",
		targetType: "external_agent",
		targetId: "agent",
		status: "open",
	});
	// The owner's own login cannot acknowledge for the run, and is told who can.
	await expect(answer(db, request!, owner)).rejects.toThrow(
		"only that run's own session can acknowledge it",
	);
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
	expect(delivered.pending.map((row) => row.id)).toEqual([request!.id]);
	await appendWorkAttemptSteps(db, {
		...caller,
		steps: [],
		appliedMessageIds: [request!.id],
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
	await note("late-update", { recordActivity: false, opensOwnerUpdate: true });
	expect(await opened()).toEqual([1, 1]);
	expect(await db.select().from(workAttempts)).toHaveLength(1);
});

describe("Work review on hand-in", () => {
	it("releases a dependent and files a linked fix when its independent check fails", async () => {
		const { db, engine, checkId, settleCheck, original } = await handedInCheck({
			outcome: "landed_unverified",
			withDependent: true,
		});
		expect(await readWork(db, checkId)).toMatchObject({
			metadata: { reviewExcludedSessionId: caller.sessionId },
		});
		expect((await readiness(db, "dependent", at))?.gates).toContainEqual(
			expect.objectContaining({ gate: "dependencies", evaluation: "passed" }),
		);
		await unguarded(engine, () =>
			db.insert(workAttempts).values(
				attemptRow("dependent-attempt", "dependent", {
					executorId: "worker",
				}),
			),
		);
		await settleCheck(
			"succeeded",
			verdictMetadata({
				verdict: "fail",
				findings: ["The endpoint still returns 500"],
			}),
		);
		const fix = await readWork(db, (await original()).reviewWorkItemId!);
		expect(fix).toMatchObject({
			parentWorkItemId: "work",
			metadata: { reviewStep: "fix" },
		});
		expect((await commentBodies(db, "dependent"))[0]).toContain(fix.id);
		expect(fix.description).toContain("The endpoint still returns 500");
	});

	async function handedInCheck(
		options: {
			startAttempt?: boolean;
			outcome?: "landed_unverified";
			withDependent?: boolean;
			shipAndVerify?: boolean;
			suspendDeliverer?: boolean;
		} = {},
	) {
		const { db, engine } = await fixture();
		await db.update(workItems).set(accountableOwner);
		if (options.withDependent) await addDependent(db);
		if (options.shipAndVerify)
			await db.update(workItems).set({
				reviewPolicy: "check",
				metadata: { shipAndVerify: "os" },
				acceptanceContract: {
					version: 1,
					doneLooksLike: "Paging shows the next invoice",
				},
			});
		const { workItem } = options.shipAndVerify
			? await settleWorkItemAttempt(db, {
					...caller,
					outcome: "landed_unverified",
					settledAt: at,
					metadata: { laneResult: { commitSha: "a".repeat(40) } },
				})
			: await handIn(db, options.outcome);
		if (options.suspendDeliverer)
			await engine.exec(`UPDATE external_agent_principals SET status = 'suspended'
				WHERE organization_id = 'org' AND id = 'agent'`);
		const checkId = workItem.reviewWorkItemId!;
		const attemptId = (number: number) => `check-attempt-${number}`;
		const startCheck = (number: number) =>
			unguarded(engine, () =>
				db
					.insert(workAttempts)
					.values(
						attemptRow(attemptId(number), checkId, { attemptNumber: number }),
					),
			);
		if (options.startAttempt !== false) await startCheck(1);
		const settleCheck = (
			outcome: "succeeded" | "failed" | "landed_unverified",
			metadata?: Record<string, JsonValue>,
			options: { number?: number; summary?: string } = {},
		) =>
			settleWorkItemAttempt(db, {
				orgId: "org",
				workItemId: checkId,
				attemptId: attemptId(options.number ?? 1),
				executor: { type: "tedi", id: "checker" },
				outcome,
				settledAt: options.number ? "2026-10-01T00:03:00.000Z" : afterHandIn,
				metadata,
				summary: options.summary,
			});
		const original = () => readWork(db, "work");
		const children = async () =>
			db.select().from(workItems).where(eq(workItems.parentWorkItemId, "work"));
		return { db, engine, checkId, startCheck, settleCheck, original, children };
	}

	it("does not turn a stale serving receipt or deployment-only verdict into a Fix or pass", async () => {
		const { db, checkId, original, children, startCheck, settleCheck } =
			await handedInCheck({ shipAndVerify: true, startAttempt: false });
		const sha = "a".repeat(40);
		const event = {
			orgId: "org",
			surface: "os",
			now: at,
			liveCommits: [sha],
			servingRevision: true,
			servingSha: sha,
			liveReviewsOnly: true,
		};
		await releaseWorkDeployBlocks(db, event);
		await startCheck(1);
		await settleCheck(
			"succeeded",
			verdictMetadata({
				verdict: "fail",
				coversVersion: `commits ${sha}`,
				evidence: `Live ${"d".repeat(40)}; Action: clicked Next; Observed: page stuck`,
			}),
		);
		expect(await getWorkRunBlockWait(db, "org", checkId, at)).toContain(sha);
		await releaseWorkDeployBlocks(db, event);
		for (const number of [2, 3]) {
			await startCheck(number);
			await settleCheck(
				"succeeded",
				verdictMetadata({
					verdict: "pass",
					coversVersion: `commits ${sha}`,
					evidence: `Deployed ${sha}`,
				}),
				{ number },
			);
		}
		expect(await original()).toMatchObject({
			disposition: "accepted",
			reviewRound: 0,
		});
		expect(await children()).toMatchObject([
			{ id: checkId, dispatchState: "held" },
		]);
	});

	it("judges a live Check on the newer recorded revision it observed", async () => {
		const { db, checkId, original, startCheck, settleCheck } =
			await handedInCheck({ shipAndVerify: true, startAttempt: false });
		const [landed, first, newer, unrelated, unrecorded] = [..."abcde"].map(
			(digit) => digit.repeat(40),
		) as [string, string, string, string, string];
		const release = (now: string) =>
			releaseWorkDeployBlocks(db, {
				orgId: "org",
				surface: "os",
				repository: "example/repo",
				now,
				liveCommits: [landed],
				servingRevision: true,
				servingSha: first,
			});
		const serve = (sha: string, time: string, params = {}) =>
			recordLiveReviewRevision(db, {
				orgId: "org",
				surface: "os",
				repository: "example/repo",
				sha,
				at: `2026-10-01T00:${time}.000Z`,
				liveCommits: [landed],
				...params,
			});
		const revisions = async () =>
			(await readWork(db, checkId)).metadata?.liveReviewRevisions;
		const observe = (number: number, sha: string) =>
			settleCheck(
				"succeeded",
				verdictMetadata({
					verdict: "pass",
					coversVersion: `commits ${landed}`,
					evidence: `Live ${sha}; Action: clicked Next; Observed: Verified from owner evidence: next invoice shown`,
				}),
				{ number },
			);

		// A parked Check has no opening receipt, so nothing is recorded for it.
		await serve(newer, "00:50");
		expect(await revisions()).toBeUndefined();
		await release(at);
		expect(await listOpenLiveReviewCommits(db, "org")).toEqual(
			new Map([["os", new Set([landed])]]),
		);

		await startCheck(1);
		await serve(newer, "01:10", { surface: "api" });
		await serve(newer, "01:10", { orgId: "other" });
		await serve(unrelated, "01:20", { liveCommits: [first] });
		await serve(unrelated, "01:30", { liveCommits: [first] });
		expect(await revisions()).toEqual([
			expect.objectContaining({ sha: unrelated, contains: false }),
		]);
		// Served, but without the delivered commit.
		await observe(1, unrelated);
		expect((await original()).disposition).toBe("accepted");

		await release(at);
		await startCheck(2);
		await serve(newer, "01:40");
		// Named by the Check, but no surface was ever read to serve it.
		await observe(2, unrecorded);
		expect((await original()).disposition).toBe("accepted");
		expect(await getWorkRunBlockWait(db, "org", checkId, at)).toContain(landed);

		// An expired first run must not turn a later unproved one into a question.
		await release(at);
		await startCheck(3);
		await observe(3, unrecorded);
		expect(await getWorkRunBlockWait(db, "org", checkId, at)).toContain(
			"Waiting for Ship",
		);

		await release(at);
		await startCheck(4);
		await observe(4, newer);
		expect(await original()).toMatchObject({
			disposition: "completed",
			metadata: {
				reviewLastVerdict: {
					verdict: "pass",
					receipt: { surface: "os", sha: newer, contains: true },
				},
			},
		});
	});

	it("does not accept a revision that was replaced before the Attempt started", () => {
		const row = (sha: string, minute: string) => ({
			surface: "os",
			sha,
			at: `2026-10-01T00:${minute}:00.000Z`,
			contains: true,
		});
		const metadata = {
			liveReviewReceipt: row("first", "01"),
			liveReviewRevisions: [
				row("replaced", "02"),
				row("current", "03"),
				row("later", "05"),
			],
		};
		const accepts = (sha: string, surface = "os") =>
			!!liveReviewReceiptOf(metadata, {
				surface,
				sha,
				startedAt: "2026-10-01T00:04:00.000Z",
			});
		expect(
			["first", "replaced", "current", "later"].map((s) => accepts(s)),
		).toEqual([false, false, true, true]);
		expect(accepts("current", "api")).toBe(false);
	});

	it.each(["pass", "fail"])(
		"waits for the serving revision before a live %s and handles duplicate Ship notices",
		async (verdict) => {
			const {
				db,
				engine,
				checkId,
				original,
				children,
				startCheck,
				settleCheck,
			} = await handedInCheck({ shipAndVerify: true, startAttempt: false });
			const sha = "a".repeat(40);
			const head = "b".repeat(40);
			const event = {
				orgId: "org",
				surface: "os",
				now: at,
				liveCommits: [sha],
				servingRevision: true,
				servingSha: head,
			};
			expect(
				await listOpenWorkDeployBlockCommits(db, "org", "os", true),
			).toEqual([sha]);
			await releaseWorkDeployBlocks(db, { ...event, surface: "api" });
			await releaseWorkDeployBlocks(db, { ...event, liveCommits: [head] });
			expect(await getWorkRunBlockWait(db, "org", checkId, at)).toContain(sha);
			await releaseWorkDeployBlocks(db, event);
			await releaseWorkDeployBlocks(db, event);
			expect(await getWorkRunBlockWait(db, "org", checkId, at)).toBeNull();
			await startCheck(1);
			const result = verdictMetadata({
				verdict,
				coversVersion: `commits ${sha}`,
				evidence: `Live ${head}; Action: clicked Next; Observed: next invoice ${verdict === "pass" ? "shown" : "missing"}`,
				findings: verdict === "fail" ? ["Next invoice missing"] : [],
			});
			await settleCheck("succeeded", result);
			await expect(settleCheck("succeeded", result)).rejects.toMatchObject({
				code: "STALE_ATTEMPT",
			});
			expect((await original()).disposition).toBe(
				verdict === "pass" ? "completed" : "accepted",
			);
			expect(
				(await children()).filter((row) => row.metadata?.reviewStep === "fix"),
			).toHaveLength(verdict === "fail" ? 1 : 0);
			if (verdict === "fail") {
				const fixId = (await original()).reviewWorkItemId!;
				await unguarded(engine, () =>
					db.insert(workAttempts).values(attemptRow("repair", fixId)),
				);
				const repaired = "c".repeat(40);
				await settleWorkItemAttempt(db, {
					orgId: "org",
					workItemId: fixId,
					attemptId: "repair",
					executor: { type: "tedi", id: "checker" },
					outcome: "landed_unverified",
					settledAt: afterHandIn,
					metadata: { laneResult: { commitSha: repaired } },
				});
				const next = (await original()).reviewWorkItemId!;
				await releaseWorkDeployBlocks(db, event);
				expect(await getWorkRunBlockWait(db, "org", next, at)).toContain(
					repaired,
				);
			}
		},
	);

	it("keeps a non-code Check independent and gives its runner a plain brief", async () => {
		const { db, engine } = await fixture();
		await db
			.update(workItems)
			.set({ workKind: "operations" })
			.where(eq(workItems.id, caller.workItemId));
		const executor = { type: "tedi" as const, id: "my-tedi" };
		await unguarded(engine, () =>
			db
				.update(workAttempts)
				.set({
					executorType: executor.type,
					executorId: executor.id,
					executorSessionId: null,
					externalSessionKey: null,
				})
				.where(eq(workAttempts.id, caller.attemptId)),
		);
		const { workItem } = await settleWorkItemAttempt(db, {
			orgId: caller.orgId,
			workItemId: caller.workItemId,
			attemptId: caller.attemptId,
			executor,
			outcome: "succeeded",
			settledAt: at,
		});
		const check = await readWork(db, workItem.reviewWorkItemId!);
		expect(check).toMatchObject({
			executorType: "external_agent",
			executorId: "any-local",
			metadata: { reviewVersion: "attempt attempt" },
		});
		expect(check.description).toContain("Independently verify");
		expect(check.description).not.toMatch(
			/bun run logs|-w connect|desktop-nightly/,
		);
		await expect(
			startWorkItemAttempt(db, {
				orgId: "org",
				workItemId: check.id,
				admissionId: "cloud-check",
				executor,
				startedAt: at,
				expiresAt: "2099-01-01T00:00:00Z",
				priceRunnerSample: async () => null,
			}),
		).rejects.toThrow("The tedi that handed in the result cannot check it");
	});

	it("preserves explicit Desktop routing requirements on an independent Check", async () => {
		const { db } = await fixture();
		await db
			.update(workItems)
			.set({
				metadata: {
					tags: ["qa:desktop", "mechanical"],
					requiredCapabilities: ["computer-use"],
					runnerCapabilities: ["demo-desktop"],
					laneDispatch: { executor: "codex" },
					localDesktop: { deviceId: "delivery-device" },
				},
			})
			.where(eq(workItems.id, caller.workItemId));

		const { workItem } = await handIn(db);
		const check = await readWork(db, workItem.reviewWorkItemId!);
		expect(check).toMatchObject({
			executorId: "any-local",
			metadata: {
				tags: ["qa:desktop"],
				requiredCapabilities: ["computer-use"],
				runnerCapabilities: ["demo-desktop"],
				reviewExcludedSessionId: caller.sessionId,
			},
		});
		expect(check.metadata).not.toHaveProperty("laneDispatch");
		expect(check.metadata).not.toHaveProperty("localDesktop");
	});

	it("preserves recorded evidence when prior findings exceed the Check description limit", async () => {
		const { db } = await fixture();
		const reviewFindings = Array.from({ length: 30 }, (_, index) => ({
			id: `F${index + 1}`,
			round: 1,
			text: `Finding ${index + 1}: ${"x".repeat(450)}`,
		}));
		const evidenceRefs = ["a", "b", "c"].map(
			(label) => `https://example.test/evidence/${label.repeat(1_000)}`,
		);
		await db
			.update(workItems)
			.set({ metadata: { reviewFindings } })
			.where(eq(workItems.id, caller.workItemId));

		const { workItem } = await settleWorkItemAttempt(db, {
			...caller,
			outcome: "succeeded",
			settledAt: at,
			metadata: laneResult("completed", { evidenceRefs }),
		});
		const { description } = await readWork(db, workItem.reviewWorkItemId!);
		expect(description).toContain(`Evidence refs: ${evidenceRefs.join(", ")}`);
		expect(description).toContain("See the original Work for the full record.");
		expect(description!.length).toBeLessThanOrEqual(10_000);
	});

	it("lets only the accountable owner close after the check following a rethink fails", async () => {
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
		await recordOverdueWorkReviews(db, "org", overdue);
		expect((await readWork(db, fix.id)).dispatchState).toBe("held");

		const item = await original();
		const decision = {
			action: "close" as const,
			reason: "Reviewed the independent evidence.",
		};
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
		expect(result).toMatchObject({
			disposition: "completed",
			reviewWorkItemId: null,
		});
		expect((await readWork(db, fix.id)).disposition).toBe("cancelled");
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
		for (const id of [checkId, "work"])
			expect(await commentBodies(db, id)).toContainEqual(
				expect.stringContaining("owner update needs acknowledgment"),
			);
	});

	it("retries a passing Check against the revised checked item before settling", async () => {
		const { db, engine, settleCheck, original } = await handedInCheck();
		const batch = db.batch.bind(db);
		vi.spyOn(db, "batch").mockImplementationOnce(async (queries) => {
			await engine.exec(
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

	it("lets evidence the owner posts after a Check stopped meet its prerequisite", async () => {
		const { settleCheck, db, engine, checkId } = await handedInCheck();
		await settleCheck(
			"succeeded",
			verdictMetadata({
				verdict: "cannot_judge",
				missing: "live page access",
				suppliedBy: { kind: "person", name: "the owner" },
			}),
		);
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
		expect(await getWorkRunBlockWait(db, "org", checkId, later)).toContain(
			"live page access",
		);
		expect((await readiness(db, checkId, later))?.ready).toBe(false);
		await post("owner", later);
		expect((await readiness(db, checkId, later))?.reasons).toEqual([]);
		const [card] = await db.select().from(workInteractions);
		expect(card?.status).toBe("cancelled");
		expect(await db.select().from(auditEvents)).toContainEqual(
			expect.objectContaining({
				resourceId: card!.id,
				action: "decision.superseded",
				metadata: expect.objectContaining({ reason: "owner_evidence_added" }),
			}),
		);
		expect(await db.select().from(workInteractionResponses)).toEqual([]);
		expect(await getWorkRunBlockWait(db, "org", checkId, later)).toBeNull();
		// Simulate a card still open from before evidence submission closed it.
		await unguarded(engine, () =>
			db
				.update(workInteractions)
				.set({ status: "open", cancelledAt: null, resolutionFence: null }),
		);
		expect((await readiness(db, checkId, later))?.ready).toBe(true);
		await unguarded(engine, () =>
			db
				.update(workInteractions)
				.set({ metadata: { ...card!.metadata, protected: true } }),
		);
		expect((await readiness(db, checkId, later))?.ready).toBe(false);
	});

	it("runs a Check that only needs time again by itself at that time", async () => {
		const { settleCheck, startCheck, db, checkId, original } =
			await handedInCheck();
		const until = "2026-10-01T06:20:00.000Z";
		const cannotJudge = verdictMetadata({
			verdict: "cannot_judge",
			missing: "An hour of runner load.",
			recheckAt: until,
		});
		await settleCheck("succeeded", cannotJudge);
		expect(await getWorkRunBlockWait(db, "org", checkId, at)).toBe(
			`Waiting until ${until}. The Check runs again by itself then: An hour of runner load`,
		);
		expect((await readiness(db, checkId, at))?.ready).toBe(false);
		expect((await readiness(db, checkId, until))?.reasons).toEqual([]);
		expect(await db.select().from(workInteractions)).toEqual([]);
		// The Work must not lapse before its Check can run.
		expect((await original()).reviewDueAt! > until).toBe(true);
		// A time that has already passed cannot restart the Check in a loop.
		await startCheck(2);
		await settleCheck(
			"succeeded",
			verdictMetadata({
				verdict: "cannot_judge",
				missing: "An hour of runner load",
				recheckAt: at,
			}),
			{ number: 2 },
		);
		expect(await db.select().from(workInteractions)).toMatchObject([
			{ targetType: "external_agent", targetId: "agent" },
		]);
		expect(await getWorkRunBlockWait(db, "org", checkId, until)).toContain(
			"asked Agent",
		);
	});

	const needsConsent = (missing: string) =>
		verdictMetadata({
			verdict: "cannot_judge",
			missing,
			suppliedBy: { kind: "person", name: "a billing admin" },
		});

	it("asks the owner once for what only a person can supply and resumes on the answer", async () => {
		const { settleCheck, startCheck, db, engine, checkId } =
			await handedInCheck();
		await addTedi(engine, "verifier");
		await settleCheck("succeeded", needsConsent("Consent for the export."));
		const [card, ...others] = await db.select().from(workInteractions);
		expect(others).toEqual([]);
		expect(card).toMatchObject({ targetType: "user", targetId: "owner" });
		expect(
			DecisionEnvelopeSchema.parse(card!.metadata.decisionDeck).options.map(
				(option) => option.id,
			),
		).toEqual(["provided", "accept", "send-back", "later"]);
		expect(await getWorkRunBlockWait(db, "org", checkId, at)).toMatch(
			/^Waiting for a billing admin \(asked .+\): Consent for the export$/,
		);
		// The question gate leaves it with the person.
		expect(await rerouteOwnerRunQuestions(db, "org", at)).toBe(0);

		// Another run missing the same thing joins the open card.
		await startCheck(2);
		await settleCheck("succeeded", needsConsent("consent for the export"), {
			number: 2,
		});
		expect(await db.select().from(workInteractions)).toHaveLength(1);
		// A different missing thing replaces it, so only one card is open.
		await startCheck(3);
		await settleCheck("succeeded", needsConsent("A signed contract"), {
			number: 3,
		});
		const open = (await db.select().from(workInteractions)).filter(
			(row) => row.status === "open",
		);
		expect(open).toHaveLength(1);
		expect(open[0]!.id).not.toBe(card!.id);
		await answer(db, open[0]!, owner);
		expect(await getWorkRunBlockWait(db, "org", checkId, at)).toBeNull();
	});

	it("asks the lead agent, never the owner, when no tedi can be picked", async () => {
		const { settleCheck, db, engine, checkId } = await handedInCheck({
			suspendDeliverer: true,
		});
		await addTedi(engine, "support");
		await addTedi(engine, "cto");
		await settleCheck(
			"succeeded",
			verdictMetadata({
				verdict: "cannot_judge",
				missing: "machine-call:<id> evidence of the sign-in",
				suppliedBy: { kind: "agent", name: "the agent that ran the Work" },
			}),
		);
		// The delivering agent is suspended and neither tedi is trusted over the other.
		const requests = () => db.select().from(workInteractions);
		expect(await requests()).toEqual([]);
		expect(await getWorkRunBlockWait(db, "org", checkId, at)).toContain(
			"request not sent",
		);
		await addLead(engine);
		expect(await reconcileUnassignedRunQuestions(db, "org", at)).toBe(1);
		const [first] = await requests();
		expect(first).toMatchObject({
			targetType: "external_agent",
			targetId: leadId,
		});
		// A legacy card that bounced from the lead to the owner moves back.
		await unguarded(engine, () =>
			db.update(workInteractions).set({
				targetType: "user",
				targetId: "owner",
				metadata: { ...first!.metadata, returnedFromLead: leadId },
			}),
		);
		expect(await rerouteOwnerRunQuestions(db, "org", at)).toBe(1);
		const rows = await requests();
		expect(rows).toHaveLength(2);
		expect(rows.find((row) => row.id === first!.id)?.status).toBe("cancelled");
		const asked = rows.find((row) => row.id !== first!.id);
		expect(asked).toMatchObject({
			status: "open",
			targetType: "external_agent",
			targetId: leadId,
		});
		expect(asked!.prompt).toContain("Work: /work/items/work\n");
		expect(asked!.prompt).toContain(
			'claim "verification", kind "test_report", with a reference as machine-call:<call id>',
		);
		const later = "2026-10-01T00:04:00.000Z";
		const post = (by: string) =>
			submitWorkItemEvidence(db, {
				orgId: "org",
				workItemId: "work",
				claimKey: "verification",
				kind: "test_report",
				uri: "machine-call:receipt",
				submittedBy: { type: "user", id: by },
				submittedAt: later,
			});
		await expect(post("member")).rejects.toThrow(/accountable owner/);
		await post("owner");
		expect(await getWorkRunBlockWait(db, "org", checkId, later)).toBeNull();
	});
	it("closes a legacy owner card without unblocking the Check when no agent can take it", async () => {
		const { settleCheck, db, engine, checkId, original } = await handedInCheck({
			suspendDeliverer: true,
		});
		await addTedi(engine, "verifier");
		await settleCheck(
			"succeeded",
			verdictMetadata({
				verdict: "cannot_judge",
				missing: "The fixture",
				suppliedBy: { kind: "agent", name: "an agent with fixture access" },
			}),
		);
		const [card] = await db.select().from(workInteractions);
		const dueAt = (await original()).reviewDueAt;
		await unguarded(engine, () =>
			db.update(workInteractions).set({
				targetType: "user",
				targetId: "owner",
				metadata: { ...card!.metadata, returnedFromLead: leadId },
			}),
		);
		await addTedi(engine, "support");
		expect(await rerouteOwnerRunQuestions(db, "org", at)).toBe(1);
		expect(await rerouteOwnerRunQuestions(db, "org", at)).toBe(0);
		expect(await db.select().from(workInteractions)).toMatchObject([
			{ id: card!.id, status: "cancelled" },
		]);
		expect(await db.select().from(workInteractionResponses)).toEqual([]);
		expect(await getWorkRunBlockWait(db, "org", checkId, at)).toContain(
			"No verification delegate",
		);
		expect((await original()).reviewDueAt).toBe(dueAt);
		await addLead(engine);
		expect(await reconcileUnassignedRunQuestions(db, "org", at)).toBe(1);
	});

	it.each(["tedi", "external_agent"] as const)(
		"asks the %s whose Attempt handed in the Work before a later settled Attempt or the lead",
		async (type) => {
			const { settleCheck, db, engine } = await handedInCheck();
			await addTedi(engine, "support");
			await addTedi(engine, "cto");
			await addLead(engine);
			await unguarded(engine, async () => {
				if (type === "tedi")
					await db
						.update(workAttempts)
						.set({
							executorType: "tedi",
							executorId: "cto",
							executorSessionId: null,
							externalSessionKey: null,
						})
						.where(eq(workAttempts.id, caller.attemptId));
				await db.insert(workAttempts).values(
					attemptRow("later", "work", {
						attemptNumber: 2,
						executorId: "support",
						runtimeState: "finished",
						outcome: "failed",
						finishedAt: at,
					}),
				);
			});
			await settleCheck(
				"succeeded",
				verdictMetadata({ verdict: "cannot_judge", missing: "The turn ids" }),
			);
			expect(await db.select().from(workInteractions)).toMatchObject([
				{ targetType: type, targetId: type === "tedi" ? "cto" : "agent" },
			]);
		},
	);
	it("asks the agent with an active Attempt before anyone who cannot add evidence", async () => {
		const { settleCheck, db, engine } = await handedInCheck();
		await addTedi(engine, "verifier");
		await addTedi(engine, "resumer");
		await unguarded(engine, () =>
			db.insert(workAttempts).values(
				attemptRow("resumed", "work", {
					attemptNumber: 9,
					executorId: "resumer",
				}),
			),
		);
		await settleCheck(
			"succeeded",
			verdictMetadata({ verdict: "cannot_judge", missing: "A receipt" }),
		);
		const [asked, ...others] = await db.select().from(workInteractions);
		expect(others).toEqual([]);
		expect(asked).toMatchObject({ targetType: "tedi", targetId: "resumer" });
		expect(asked!.prompt).toContain("tedix work submit-evidence work ");
	});
	it("queues the named agent and keeps failed delivery visible", async () => {
		const { settleCheck, db, engine, checkId } = await handedInCheck({
			suspendDeliverer: true,
		});
		await addTedi(engine, "a-support");
		await addTedi(engine, "cto");
		await settleCheck(
			"succeeded",
			verdictMetadata({
				verdict: "cannot_judge",
				missing: "A receipt",
				suppliedBy: { kind: "agent", name: "CTO" },
			}),
		);
		const rows = await pendingCheckHelp(db, "org", checkId);
		expect(rows).toMatchObject([{ targetId: "cto" }]);
		await recordCheckHelpDelivery(db, rows[0]!, "Unavailable", true);
		expect(await pendingCheckHelp(db, "org", checkId)).toEqual([]);
		const [retry] = await pendingCheckHelp(db, "org");
		expect(retry).toMatchObject({ ...rows[0], delivery: "retry" });
		await recordCheckHelpDelivery(db, retry!, "Agent unavailable", true);
		await recordCheckHelpDelivery(db, rows[0]!, null);
		expect(await pendingCheckHelp(db, "org")).toEqual([]);
		expect(await getWorkRunBlockWait(db, "org", checkId, at)).toContain(
			"Unanswered — Agent unavailable",
		);
	});
	it("asks the delegate, not the owner, for what an agent can supply", async () => {
		const { settleCheck, db, engine, checkId } = await handedInCheck({
			suspendDeliverer: true,
		});
		await addTedi(engine, "verifier");
		await settleCheck(
			"succeeded",
			verdictMetadata({
				verdict: "cannot_judge",
				missing: "The owner's sign-in log",
				suppliedBy: { kind: "agent", name: "an agent with gateway logs" },
			}),
		);
		expect(await db.select().from(workInteractions)).toMatchObject([
			{ targetType: "tedi", targetId: "verifier" },
		]);
		expect(await getWorkRunBlockWait(db, "org", checkId, at)).toBe(
			"Unanswered — asked verifier for an agent with gateway logs: The owner's sign-in log",
		);
	});

	it.each(["accept", "send_back"] as const)(
		"lets only the accountable owner %s Work its Check could not prove",
		async (action) => {
			const { settleCheck, db, checkId, original } = await handedInCheck();
			await settleCheck("succeeded", needsConsent("Consent for the export"));
			const decide = (actorId: string) =>
				settleWaitingCheck(db, {
					orgId: "org",
					checkId,
					actorId,
					action,
					at: "2026-10-01T00:04:00.000Z",
				});
			await expect(decide("peer")).rejects.toThrow(/accountable person/);
			await decide("owner");
			const check = await readWork(db, checkId);
			if (action === "accept") {
				expect((await original()).disposition).toBe("completed");
				expect(check.disposition).toBe("completed");
			} else {
				expect(await original()).toMatchObject({
					disposition: "accepted",
					handedInAt: null,
					reviewWorkItemId: null,
					metadata: {
						handInFeedback: {
							reason: expect.stringContaining("Consent for the export"),
						},
					},
				});
				expect(check.disposition).toBe("cancelled");
			}
			await expect(decide("owner")).rejects.toThrow(/no longer waiting/);
		},
	);

	const provideComputerUse = (db: Db) =>
		db.insert(workItems).values(
			workRow("provider", {
				projectId: "area",
				...accountableOwner,
				metadata: { providesCapability: "computer-use" },
			}),
		);

	it("moves a parked Check onto the shared question of the Work that provides its capability", async () => {
		const { settleCheck, db, engine, checkId } = await handedInCheck();
		await addTedi(engine, "verifier");
		await settleCheck(
			"succeeded",
			verdictMetadata({
				verdict: "cannot_judge",
				missing: "This host has no native controls",
				missingCapability: "computer-use",
			}),
		);
		const requests = () => db.select().from(workInteractions);
		const [own] = await requests();
		expect(own).toMatchObject({ workItemId: checkId, status: "open" });
		// No Work provides it yet, so the Check keeps its own request.
		expect(await groupCapabilityPrerequisites(db, "org", at)).toBe(0);
		await provideComputerUse(db);
		expect(await groupCapabilityPrerequisites(db, "org", at)).toBe(1);
		expect(await groupCapabilityPrerequisites(db, "org", at)).toBe(0);
		const rows = await requests();
		expect(rows.find((row) => row.id === own!.id)?.status).toBe("cancelled");
		const open = rows.filter((row) => row.status === "open");
		expect(open).toHaveLength(1);
		expect(open[0]).toMatchObject({
			workItemId: "provider",
			targetId: "verifier",
		});
		// The next Check that misses it joins the open question.
		expect(await capabilityQuestion(db, "org", "computer-use")).toMatchObject({
			interactionId: open[0]!.id,
			prompt: null,
		});
		expect(await getWorkRunBlockWait(db, "org", checkId, at)).toContain(
			"provider",
		);
		await db
			.update(workItems)
			.set({ disposition: "completed", completedAt: at })
			.where(eq(workItems.id, "provider"));
		expect(await getWorkRunBlockWait(db, "org", checkId, at)).toBeNull();
	});

	it("asks a newly parked Check's missing capability on the shared question only", async () => {
		const { settleCheck, db, engine, checkId } = await handedInCheck();
		await addTedi(engine, "verifier");
		await provideComputerUse(db);
		await settleCheck(
			"succeeded",
			verdictMetadata({
				verdict: "cannot_judge",
				missing: "This host has no native controls",
				missingCapability: "desktop-control",
			}),
		);
		const [request, ...others] = await db.select().from(workInteractions);
		expect(others).toEqual([]);
		expect(request).toMatchObject({ workItemId: "provider", status: "open" });
		expect(await getWorkRunBlockWait(db, "org", checkId, at)).toContain(
			"computer-use",
		);
		await answer(db, request!, { type: "tedi", id: "verifier" });
		expect(await getWorkRunBlockWait(db, "org", checkId, at)).toBeNull();
	});

	function waitForDeploy(
		settleCheck: Awaited<ReturnType<typeof handedInCheck>>["settleCheck"],
		commitSha: string,
		surface: string | null,
	) {
		return settleCheck(
			"succeeded",
			verdictMetadata({
				verdict: "cannot_judge",
				missing: "The requested surface has not released the fix",
				blocked: { kind: "deploy", commitSha, surface },
			}),
		);
	}

	it("records an overdue notice once without replacing a Check waiting for Ship", async () => {
		const { settleCheck, checkId, original, children, db } =
			await handedInCheck();
		const commitSha = "c".repeat(40);
		await waitForDeploy(settleCheck, commitSha, null);
		const { reviewDueAt } = await original();
		await recordOverdueWorkReviews(db, "org", overdue);
		await recordOverdueWorkReviews(db, "org", overdue);
		expect((await children()).map((child) => child.id)).toEqual([checkId]);
		expect(await getWorkRunBlockWait(db, "org", checkId, overdue)).toContain(
			commitSha,
		);
		expect(await db.select().from(workInteractions)).toEqual([]);
		expect(
			(await commentBodies(db, "work")).filter((b) =>
				b.startsWith("Review overdue"),
			),
		).toHaveLength(1);
		expect((await original()).reviewDueAt).toBe(reviewDueAt);
	});

	it("logs a failed overdue Check read and retries the notice on the next sweep", async () => {
		const { db, checkId } = await handedInCheck({ startAttempt: false });
		const select = db.select.bind(db);
		const read = vi
			.spyOn(db, "select")
			.mockImplementationOnce(() => select())
			.mockImplementationOnce(() => {
				throw new Error("Check read failed");
			});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await recordOverdueWorkReviews(db, "org", overdue);
			expect(warn).toHaveBeenCalledWith(
				"[overdue-work-reviews] Check read failed",
				{ orgId: "org", workItemId: "work", checkId, errorName: "Error" },
			);
			expect(await commentBodies(db, "work")).not.toContainEqual(
				expect.stringMatching(/^Review overdue/),
			);
			await recordOverdueWorkReviews(db, "org", overdue);
			expect(await commentBodies(db, "work")).toContainEqual(
				expect.stringMatching(/^Review overdue.* The Check /),
			);
		} finally {
			read.mockRestore();
			warn.mockRestore();
		}
	});

	it("writes the overdue notice when the linked Check is missing", async () => {
		const { db, checkId } = await handedInCheck({ startAttempt: false });
		await db.delete(workItems).where(eq(workItems.id, checkId));

		await recordOverdueWorkReviews(db, "org", overdue);

		expect(await commentBodies(db, "work")).toContainEqual(
			expect.stringMatching(/^Review overdue/),
		);
	});

	it.each([
		[null, "ship-workflow"],
		["Desktop", "desktop"],
		["core-copy", "core-copy"],
		["ship-workflow", "ship-workflow"],
	])(
		"releases a Check requesting %s with matching %s evidence",
		async (requested, surface) => {
			const { settleCheck, checkId, db } = await handedInCheck();
			const commitSha = "d".repeat(40);
			await waitForDeploy(settleCheck, commitSha, requested);
			const unrelated =
				requested === null
					? ["core-copy"]
					: [
							"all",
							"api",
							"cli",
							"desktop-nightly",
							"core-copy",
							"ship-workflow",
						];
			for (const otherSurface of unrelated.filter(
				(other) => other !== surface,
			)) {
				await releaseWorkDeployBlocks(db, {
					orgId: "org",
					liveCommits: [commitSha],
					surface: otherSurface,
					now: at,
				});
				expect(await getWorkRunBlockWait(db, "org", checkId, at)).toContain(
					commitSha,
				);
			}
			expect(await listOpenWorkDeployBlockCommits(db, "org", surface)).toEqual([
				commitSha,
			]);
			await releaseWorkDeployBlocks(db, {
				orgId: "org",
				liveCommits: [commitSha],
				surface,
				now: at,
			});
			expect(await getWorkRunBlockWait(db, "org", checkId, at)).toBeNull();
		},
	);

	it("reaps an overdue queued Check and its reservations when another executor starts", async () => {
		const { db, engine, checkId, original } = await handedInCheck({
			startAttempt: false,
		});
		const expiresAt = "2026-10-30T00:00:00.000Z";
		const held = {
			orgId: "org",
			workItemId: checkId,
			admissionId: "queued-admission",
			reservedAt: at,
			expiresAt,
		};
		await unguarded(engine, async () => {
			await db.insert(workAttempts).values(
				attemptRow("check-queued", checkId, {
					admissionId: held.admissionId,
					runtimeState: "queued",
					expiresAt,
				}),
			);
			await db.insert(workResourceReservations).values({
				...held,
				id: "check-resource",
				poolId: "pool",
				poolVersion: 1,
				resourceKey: "executor",
				quantity: 1,
			});
			await db.insert(workBudgetReservations).values({
				...held,
				id: "check-budget",
				envelopeId: "envelope",
				envelopeVersion: 1,
				amountMicros: 1000,
			});
		});
		const due = Date.parse((await original()).reviewDueAt!);
		const attemptGate = async (derivedAt: string) =>
			(await readiness(db, checkId, derivedAt))?.gates.find(
				(gate) => gate.gate === "attempt",
			)?.evaluation;
		expect(await attemptGate(new Date(due - 1000).toISOString())).toBe(
			"failed",
		);
		const afterDue = new Date(due + 1000).toISOString();
		expect(await attemptGate(afterDue)).toBe("passed");
		const check = await readWork(db, checkId);
		await addTedi(engine, "next-checker");
		const admission = await prepareWorkAdmission(db, {
			id: "next-admission",
			orgId: "org",
			workItemId: checkId,
			expectedWorkItemVersion: check.version,
			expectedAdmissionSpecRevision: check.admissionSpecRevision,
			executorType: "tedi",
			executorId: "next-checker",
			now: afterDue,
			leaseTtlMs: 300_000,
		});
		const { attempt } = await startWorkItemAttempt(db, {
			orgId: "org",
			workItemId: checkId,
			admissionId: admission.id,
			admission,
			executor: { type: "tedi", id: "next-checker" },
			startedAt: afterDue,
			expiresAt: admission.expiresAt,
			priceRunnerSample: async () => null,
		});
		expect(attempt).toMatchObject({
			attemptNumber: 2,
			runtimeState: "running",
		});
		const [expired, resource, budget, events] = await db.batch([
			db.select().from(workAttempts).where(eq(workAttempts.id, "check-queued")),
			db
				.select()
				.from(workResourceReservations)
				.where(eq(workResourceReservations.id, "check-resource")),
			db
				.select()
				.from(workBudgetReservations)
				.where(eq(workBudgetReservations.id, "check-budget")),
			db
				.select()
				.from(workEvents)
				.where(eq(workEvents.attemptId, "check-queued")),
		]);
		expect(expired[0]).toMatchObject({
			runtimeState: "expired",
			outcome: "expired",
			finishedAt: afterDue,
			expiresAt,
		});
		expect(resource[0]).toMatchObject({
			state: "expired",
			settledAt: afterDue,
		});
		expect(budget[0]).toMatchObject({ state: "released", settledAt: afterDue });
		expect(events).toMatchObject([
			{
				eventType: "attempt.expired",
				payload: { reason: "review_overdue", reapedBy: "admission" },
			},
		]);
	});

	it("converges: posts findings once, re-checks the change, and completes only on a pass naming the checked version", async () => {
		const { db, engine, settleCheck, original } = await handedInCheck();
		let n = 0;
		const run = async (
			workItemId: string,
			outcome: "succeeded",
			metadata: Record<string, JsonValue>,
		) => {
			const id = `run-${++n}`;
			await unguarded(engine, () =>
				db.insert(workAttempts).values(
					attemptRow(id, workItemId, {
						executorId: `runner-${n}`,
						attemptNumber: n + 1,
					}),
				),
			);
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
		const step = async () => readWork(db, (await original()).reviewWorkItemId!);
		const notes = () => commentBodies(db, "work");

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
		expect((await original()).metadata?.reviewFindings).toMatchObject([
			{ id: "F1", text: "The endpoint returns 500" },
			{ id: "F2", text: "The login page is slow", preExisting: true },
		]);

		await run((await step()).id, "succeeded", {
			laneResult: { commitSha: "a".repeat(40) },
		});
		const second = await step();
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

		await run((await step()).id, "succeeded", {
			laneResult: { commitSha: "b".repeat(40) },
		});
		const last = await step();
		await run(last.id, "succeeded", {
			laneResult: {
				outcome: "review_verdict",
				verdict: "pass",
				coversVersion: `commits ${"a".repeat(40)}`,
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
			metadata: { reviewRoundsToPass: 3 },
		});
	});

	it("never creates a review of a review step", async () => {
		const { db, checkId, settleCheck } = await handedInCheck();
		await db
			.update(workItems)
			.set({ reviewPolicy: "check" })
			.where(eq(workItems.id, checkId));
		await settleCheck("succeeded", verdictMetadata({ verdict: "pass" }));
		expect(
			await db
				.select()
				.from(workItems)
				.where(eq(workItems.parentWorkItemId, checkId)),
		).toEqual([]);
	});

	it("holds an approval hand-in for its assigned reviewer only", async () => {
		const { db } = await fixture();
		await db.update(projects).set({ metadata: {} });
		await db
			.update(workItems)
			.set({ reviewPolicy: "approval", ...accountableOwner });
		await addDependent(db);
		await handIn(db);
		expect((await readiness(db, "dependent", at))?.gates).toContainEqual(
			expect.objectContaining({ gate: "dependencies", evaluation: "failed" }),
		);
		const approve = (id: string) =>
			completeWorkItem(db, {
				orgId: "org",
				workItemId: "work",
				completedAt: afterHandIn,
				actor: { type: "user", id },
			});
		await expect(approve("other")).rejects.toThrow("assigned reviewer");
		await expect(approve("owner")).resolves.toMatchObject({
			disposition: "completed",
		});
		expect(
			(await readiness(db, "dependent", afterHandIn))?.gates,
		).toContainEqual(
			expect.objectContaining({ gate: "dependencies", evaluation: "passed" }),
		);
	});

	it("returns a landed hand-in once without releasing dependent Work", async () => {
		const { db, engine } = await fixture();
		await db.update(workItems).set({
			reviewPolicy: "approval",
			reviewerType: "user",
			reviewerId: "owner",
			executorType: "external_agent",
			executorId: "any-local",
			...accountableOwner,
		});
		const { workItem: handedIn } = await settleWorkItemAttempt(db, {
			...caller,
			outcome: "landed_unverified",
			settledAt: at,
			metadata: {
				settlement: { mode: "commit", commitShas: ["a".repeat(40)] },
			},
		});
		await addDependent(db);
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
		expect(await readWork(db, "work")).toMatchObject({
			disposition: "accepted",
			reviewPolicy: "approval",
			handedInAt: null,
			handedInAttemptId: null,
			reviewDueAt: null,
			dispatchState: "ready",
		});
		await expect(
			engine.exec(`
			INSERT INTO work_admissions
				(id, org_id, work_item_id, work_item_version, admission_spec_revision,
				 executor_type, executor_id, decision, decided_at, created_at, expires_at)
			VALUES ('dependent-admission', 'org', 'dependent', 1, 'dependent-revision',
				'human', 'owner', 'admitted', '${start}', '${start}', '${expiry}');
		`),
		).rejects.toThrow("admission dependency blocked");
		await expect(
			completeWorkItem(db, {
				orgId: "org",
				workItemId: "work",
				actor: owner,
				expectedWorkItemVersion: handedIn.version,
			}),
		).rejects.toThrow("new hand-in");
	});

	it("queues a missing Check once when requested and never opens a second", async () => {
		const { db } = await fixture();
		await db
			.update(workItems)
			.set({ reviewPolicy: "approval", ...accountableOwner });
		await handIn(db);
		const [unassigned] = await db
			.update(workItems)
			.set({ reviewPolicy: "check", reviewDueAt: null })
			.where(eq(workItems.id, "work"))
			.returning();
		const requestCheck = (
			item: Parameters<typeof changePendingWorkReviewPolicy>[1],
		) => changePendingWorkReviewPolicy(db, item, "check", owner, afterHandIn);
		const changed = await requestCheck(unassigned!);
		expect(changed.reviewDueAt).toBeTruthy();
		await requestCheck(changed);
		// Switching to approval and back must not open a second Check.
		await db
			.update(workItems)
			.set({ reviewPolicy: "approval" })
			.where(eq(workItems.id, "work"));
		await expect(requestCheck(await readWork(db, "work"))).rejects.toThrow();
		const checks = await db
			.select({ id: workItems.id })
			.from(workItems)
			.where(eq(workItems.reviewOfWorkItemId, "work"));
		expect(checks).toEqual([{ id: changed.reviewWorkItemId }]);
	});

	it("honors an explicit Check after self-verification", async () => {
		const { db } = await fixture();
		await db.update(projects).set({ metadata: {} });
		await db.update(workItems).set({ reviewPolicy: "check" });
		await insertProof(db);
		await handIn(db);
		// No rule requires it, but the explicit Check still waits.
		await completeWorkWaitingOnUnrequiredChecks(db, {
			orgId: "org",
			now: "2026-10-01T00:10:00.000Z",
		});
		expect(await readWork(db, "work")).toMatchObject({
			disposition: "accepted",
			reviewWorkItemId: expect.any(String),
		});
	});

	async function landedFix(db: Db) {
		await db.update(workItems).set({
			riskLevel: "medium",
			reviewPolicy: "check",
			handedInAt: start,
			landedAt: start,
			reviewWorkItemId: "fix",
			reviewRound: 1,
		});
		await db.insert(workItems).values(
			workRow("fix", {
				title: "Fix: Lease fixture",
				riskLevel: "medium",
				reviewPolicy: "none",
				reviewOfWorkItemId: "work",
				parentWorkItemId: "work",
				landedAt: start,
				metadata: { reviewStep: "fix" },
			}),
		);
	}

	it("lets the owner close a landed Fix, but not unlanded Work or Work with an open Check", async () => {
		const { db } = await fixture();
		const close = async (id: string) =>
			completeCheckedWork(
				db,
				await readWork(db, id),
				"owner",
				"Done.",
				afterHandIn,
			);
		await expect(close("work")).rejects.toThrow(
			"not waiting for an independent Check",
		);
		await landedFix(db);
		await expect(close("fix")).resolves.toMatchObject({
			disposition: "completed",
		});

		await db.insert(workItems).values([
			workRow("check", {
				reviewOfWorkItemId: "critical",
				metadata: { reviewStep: "check" },
			}),
			workRow("critical", {
				riskLevel: "critical",
				reviewPolicy: "check",
				handedInAt: start,
				landedAt: start,
				reviewWorkItemId: "check",
			}),
		]);
		await expect(close("critical")).rejects.toThrow(
			"not waiting for an independent Check",
		);
	});

	it("completes landed low and medium risk Work from the backlog and leaves high risk, fresh landings and requested reruns", async () => {
		const { db, engine } = await fixture();
		await db.update(projects).set({ metadata: {} });
		await landedFix(db);
		const now = "2026-10-02T12:00:00.000Z";
		await db.insert(workItems).values([
			workRow("high", { riskLevel: "high", landedAt: start }),
			workRow("fresh", {
				riskLevel: "medium",
				landedAt: "2026-10-02T11:00:00.000Z",
			}),
			workRow("escalated", {
				riskLevel: "medium",
				landedAt: start,
				handedInAt: start,
				reviewPolicy: "check",
				reviewRound: 4,
			}),
			workRow("held", { riskLevel: "medium" }),
			workRow("rerun", { riskLevel: "medium" }),
		]);
		// Both landed without landedAt; a person asked to run "rerun" again.
		await unguarded(engine, () =>
			db
				.insert(workAttempts)
				.values(
					["held", "rerun"].map((id) => landedAttemptRow(`${id}-landing`, id)),
				),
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
		await completeLandedWork(db, { orgId: "org", now });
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
		expect(await completeLandedWork(db, { orgId: "org", now })).toBe(0);
	});

	it("requires a Check despite self-verification in an always-check area", async () => {
		const { db } = await fixture();
		await insertProof(db);
		expect((await handIn(db)).workItem).toMatchObject({
			disposition: "accepted",
			reviewWorkItemId: expect.any(String),
		});
	});

	it("honors a person's skip in an always-check area", async () => {
		const { db } = await fixture();
		await db.update(workItems).set({ metadata: { reviewSkippedByUser: true } });
		expect((await handIn(db)).workItem).toMatchObject({
			disposition: "completed",
			reviewWorkItemId: null,
		});
	});
});

describe("Run blocker routing", () => {
	it("parks a tedi lane only on its own machine approval until the owner decides", async () => {
		const { db, engine } = await fixture("tedi");
		await addTedi(engine, "gardener");
		await db.update(workItems).set({
			acceptanceContract: { version: 1, doneLooksLike: "Deliver evidence" },
		});
		await db.update(workAttempts).set({
			version: 2,
			metadata: { lane: true, routing: { model: "gardener" } },
		});
		const proposalId = crypto.randomUUID();
		const payload = (chat: string) => ({ call: { commandChat: chat } });
		await db.insert(tediApprovalRequests).values({
			id: proposalId,
			orgId: "org",
			tediId: "gardener",
			actionType: "machine.home_write",
			description: "Check the checkout",
			payload: payload("another-session"),
			createdAt: start,
			expiresAt: expiry,
		});
		const settle = () =>
			settleWorkItemAttempt(db, {
				...caller,
				externalSessionKey: "tedi:session",
				outcome: "cancelled",
				settledAt: at,
				metadata: laneResult("blocked", {
					blocked: { kind: "approval", proposalId },
				}),
			});
		await expect(settle()).rejects.toThrow(
			"Approval must belong to this Work revision",
		);
		await db
			.update(tediApprovalRequests)
			.set({ payload: payload("session") })
			.where(eq(tediApprovalRequests.id, proposalId));
		await settle();
		expect(await getWorkRunBlockWait(db, "org", "work", at)).toBe(
			`Waiting for approval ${proposalId}`,
		);
		await db
			.update(tediApprovalRequests)
			.set({ status: "approved", resolvedAt: at })
			.where(eq(tediApprovalRequests.id, proposalId));
		expect(await getWorkRunBlockWait(db, "org", "work", at)).toBeNull();
	});

	it("closes only the ended Attempt's own checkout cards, also one that arrives late", async () => {
		const { db, engine } = await fixture("tedi");
		await addTedi(engine, "gardener");
		await db.update(workItems).set({
			acceptanceContract: { version: 1, doneLooksLike: "Deliver evidence" },
		});
		await db.update(workAttempts).set({
			version: 2,
			metadata: { lane: true, routing: { model: "gardener" } },
		});
		const attemptId = crypto.randomUUID();
		await unguarded(engine, () =>
			db.update(workAttempts).set({ id: attemptId }),
		);
		const card = async (workspace: string | null, fields = {}) => {
			const id = crypto.randomUUID();
			await db.insert(tediApprovalRequests).values({
				id,
				orgId: "org",
				tediId: "gardener",
				actionType: "machine.home_write",
				description: "Run a command",
				payload: {
					call: {
						commandChat: "session",
						input: {
							command: "python3 edit.py",
							...(workspace && { workspace }),
						},
					},
				},
				createdAt: start,
				expiresAt: expiry,
				...fields,
			});
			return id;
		};
		const own = machineAttemptWorkspace(attemptId);
		const mine = await card(own);
		const approved = await card(own, { status: "approved", resolvedAt: at });
		const kept = [
			await card(null),
			await card("fix-0a1b2c3d"),
			await card(machineAttemptWorkspace(crypto.randomUUID())),
			await card(own, { actionType: "mcp.tool_call" }),
		];
		const status = async (id: string) =>
			(
				await db
					.select()
					.from(tediApprovalRequests)
					.where(eq(tediApprovalRequests.id, id))
			)[0]?.status;
		// Pausing keeps the Attempt, so its card stays.
		await db.update(workAttempts).set({ runtimeState: "waiting", version: 3 });
		expect(await status(mine)).toBe("pending");
		await db.update(workAttempts).set({ runtimeState: "running", version: 4 });

		await settleWorkItemAttempt(db, {
			...caller,
			attemptId,
			externalSessionKey: "tedi:session",
			outcome: "cancelled",
			settledAt: at,
			metadata: laneResult("blocked", {
				blocked: { kind: "approval", proposalId: mine },
			}),
		});
		expect(await status(mine)).toBe("cancelled");
		expect(await status(approved)).toBe("approved");
		for (const id of kept) expect(await status(id)).toBe("pending");
		// Nobody can approve the closed card, so the Work asks for a review.
		expect(await getWorkRunBlockWait(db, "org", "work", at)).toContain(
			`Waiting for review of approval ${mine}`,
		);

		const late = await card(own);
		expect(await status(late)).toBe("cancelled");
		const audits = await db.select().from(auditDeliveryOutbox);
		expect(
			audits
				.filter((row) => row.action === "approval.cancelled")
				.map((row) => [row.resourceId, row.metadata?.attemptId]),
		).toEqual([
			[mine, attemptId],
			[late, attemptId],
		]);
	});

	it("withdraws only the open requests of the task, run or chat that ended", async () => {
		const { db, engine } = await fixture("tedi");
		await addTedi(engine, "gardener");
		const request = async (payload: Record<string, JsonValue>, fields = {}) => {
			const id = crypto.randomUUID();
			await db.insert(tediApprovalRequests).values({
				id,
				orgId: "org",
				tediId: "gardener",
				actionType: "mcp.tool_call",
				description: "Send a note",
				payload,
				createdAt: start,
				expiresAt: expiry,
				...fields,
			});
			return id;
		};
		const status = async (id: string) =>
			(
				await db
					.select()
					.from(tediApprovalRequests)
					.where(eq(tediApprovalRequests.id, id))
			)[0]?.status;
		const task = await request({ workItemId: "work" });
		const answered = await request(
			{ workItemId: "work" },
			{ status: "approved", resolvedAt: at },
		);
		const otherTask = await request({ workItemId: "another" });
		const chat = { organizationId: "org", conversationId: "chat-1" };
		const stopped = await request({ homeRunId: "run-stopped" });
		const done = await request({ homeRunId: "run-done" });
		await db.insert(kernelRuntimeRuns).values([
			{ ...chat, id: "run-stopped", status: "requires_approval" },
			{ ...chat, id: "run-done", status: "running" },
		]);
		const inChat = await request({ conversationId: "chat-1" });
		const inOtherChat = await request({ conversationId: "chat-2" });
		const direct = await request({});
		const viaChat = { ...chat, createdAt: at, archived: true };
		await db.insert(kernelConversations).values({
			...chat,
			id: kernelConversationRowId(chat.organizationId, chat.conversationId),
			lastMessageAt: at,
		});
		await recordKernelConversationArchived(db, { ...viaChat, archived: false });

		// A run that ends while its task goes on keeps the task's requests.
		await unguarded(engine, () =>
			db.update(workAttempts).set({
				finishedAt: at,
				outcome: "failed",
				runtimeState: "failed",
			}),
		);
		expect(await status(task)).toBe("pending");
		await db.update(workItems).set({ disposition: "cancelled" });
		for (const [id, next] of [
			["run-stopped", "canceled"],
			["run-done", "completed"],
		] as const)
			await db
				.update(kernelRuntimeRuns)
				.set({ status: next })
				.where(eq(kernelRuntimeRuns.id, id));
		await recordKernelConversationArchived(db, viaChat);
		await withdrawEndedChatApprovals(db, { ...chat, ids: [direct, answered] });

		expect({
			task: await status(task),
			stopped: await status(stopped),
			inChat: await status(inChat),
			direct: await status(direct),
		}).toEqual({
			task: "cancelled",
			stopped: "cancelled",
			inChat: "cancelled",
			direct: "cancelled",
		});
		for (const id of [otherTask, done, inOtherChat])
			expect(await status(id)).toBe("pending");
		expect(await status(answered)).toBe("approved");
		const audits = await db.select().from(auditDeliveryOutbox);
		expect(
			audits
				.filter((row) => row.action === "approval.cancelled")
				.map((row) => [row.resourceId, row.metadata?.reason]),
		).toEqual([
			[task, "task_ended"],
			[stopped, "parent_run_canceled"],
			[inChat, "chat_ended"],
			[direct, "chat_ended"],
		]);
		// A withdrawn request stays withdrawn.
		expect(
			await resolveApprovalRequest(db, task, {
				status: "approved",
				resolvedBy: "user:owner",
			}),
		).toBeUndefined();
	});

	it.each([
		["Which test fixture covers this case?", true, "tedi"],
		["Can you sign in and complete OAuth consent?", true, "user"],
		["Is the evidence on the linked Work sufficient?", false, "judged"],
	])(
		"routes the blocker %s with delegate configured=%s",
		async (question, delegate, targetType) => {
			const { db, engine } = await fixture();
			const addDelegate = () => addTedi(engine, "verifier");
			if (delegate) await addDelegate();
			await settleBlockedLane(db, { kind: "person", question });
			expect(await getWorkRunBlockWait(db, "org", "work", at)).toContain(
				question,
			);
			if (!delegate) {
				expect(await db.select().from(workInteractions)).toEqual([]);
				const judge = async () => "investigate" as const;
				expect(
					await reconcileUnassignedRunQuestions(db, "org", at, { judge }),
				).toBe(0);
				await addDelegate();
				const counts = await Promise.all([
					reconcileUnassignedRunQuestions(db, "org", at, { judge }),
					reconcileUnassignedRunQuestions(db, "org", at, { judge }),
				]);
				expect(counts.sort()).toEqual([0, 1]);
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
			await answer(db, request!, { type: "tedi", id: "verifier" });
			expect(await getWorkRunBlockWait(db, "org", "work", at)).toBeNull();
		},
	);

	it("moves an open owner question that is not owner-only to the delegate", async () => {
		const { db, engine } = await fixture();
		await db.update(workItems).set({
			...accountableOwner,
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
		await addTedi(engine, "verifier");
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
	});
});

describe("Attempt lease write fences", () => {
	it.each([
		["unread", "succeeded", { seq: 8, kind: "error" }],
		["delivered", "failed", { seq: 8, kind: "error" }],
		["applied", "succeeded", undefined],
	] as const)(
		"accounts for a %s follow-up when the Attempt settles as %s",
		async (state, outcome, expectedRefusal) => {
			const { db } = await fixture();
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
				sender: owner,
				at,
			});
			if (state !== "unread")
				await appendWorkAttemptSteps(db, {
					...caller,
					steps: [],
					...(state === "applied" ? { appliedMessageIds: [message!.id] } : {}),
					at,
				});
			await settleWorkItemAttempt(db, {
				...caller,
				outcome,
				settledAt: at,
			});
			const log = await listWorkAttemptSteps(db, {
				orgId: caller.orgId,
				workItemId: caller.workItemId,
				at,
			});
			const [answer, ...followUpSteps] = log.steps;
			expect(answer).toMatchObject({
				seq: 7,
				kind: "message",
				text: "Final answer",
			});
			expect(followUpSteps).toEqual(
				expectedRefusal
					? [
							expect.objectContaining({
								...expectedRefusal,
								text: expect.stringContaining("Follow-up not applied"),
							}),
						]
					: [],
			);
		},
	);

	const successor = {
		executorType: "external_agent",
		executorId: "other",
		executorSessionId: "other-session",
		externalSessionKey: "codex:other",
		attemptNumber: 2,
	} as const;

	it.each([
		["at expiry", expiry, caller],
		["after expiry", "2026-10-01T00:05:00.001Z", caller],
		["superseded", at, caller],
		["wrong session", at, { ...caller, sessionId: "other-session" }],
		["wrong session key", at, { ...caller, externalSessionKey: "codex:other" }],
	] as const)(
		"rejects heartbeat and settlement without writing: %s",
		async (scenario, time, input) => {
			const { db, engine } = await fixture();
			if (scenario === "superseded") {
				// Also exercise the fence if historical data retained an active predecessor.
				await engine.exec("DROP INDEX uniq_work_attempt_active");
				await unguarded(engine, () =>
					db
						.insert(workAttempts)
						.values(attemptRow("successor", "work", successor)),
				);
			}
			const before = await db.select().from(workAttempts);
			const resources = await db.select().from(workResourceReservations);
			const budgets = await db.select().from(workBudgetReservations);
			await expect(
				heartbeatWorkItemAttempt(db, {
					...input,
					heartbeatAt: time,
					leaseTtlMs: 300_000,
				}),
			).rejects.toMatchObject({ code: "STALE_ATTEMPT" });
			await expect(
				settleWorkItemAttempt(db, {
					...input,
					settledAt: time,
					outcome: "succeeded",
				}),
			).rejects.toMatchObject({ code: "STALE_ATTEMPT" });
			expect(await db.select().from(workAttempts)).toEqual(before);
			expect(await db.select().from(workResourceReservations)).toEqual(
				resources,
			);
			expect(await db.select().from(workBudgetReservations)).toEqual(budgets);
			expect(await db.select().from(workEvents)).toEqual([]);
			expect((await readWork(db, "work")).disposition).toBe("accepted");
		},
	);
	it("settles inaccessible verification as finished without authorizing completion", async () => {
		const { db, engine } = await fixture();
		await unguarded(engine, async () => {
			await engine.exec(
				"UPDATE work_attempts SET attempt_number = 2, version = version + 1 WHERE id = 'attempt'",
			);
			await db.insert(workAttempts).values(
				attemptRow("earlier", "work", {
					executorId: "owner",
					startedAt: "2026-09-30T23:00:00.000Z",
					heartbeatAt: start,
					expiresAt: null,
					finishedAt: start,
					runtimeState: "expired",
					outcome: "expired",
				}),
			);
		});
		const settled = await settleWorkItemAttempt(db, {
			...caller,
			settledAt: at,
			outcome: "landed_unverified",
			metadata: {
				runnerMetrics: {
					firstAdmittedAt: start,
					admissionCount: 99,
					executorId: "spoof",
				},
			},
		});
		// Runner-reported identity and admission history are replaced.
		expect(settled.attempt).toMatchObject({
			runtimeState: "finished",
			outcome: "landed_unverified",
			metadata: {
				runnerMetrics: {
					executorId: "agent",
					executorType: "external_agent",
					firstAdmittedAt: "2026-09-30T23:00:00.000Z",
					admissionCount: 2,
					wallTimeMs: 3_660_000,
				},
			},
		});
		await expect(
			completeWorkItem(db, {
				...agentCompletion,
				completedAt: afterHandIn,
			}),
		).rejects.toThrow();
		expect((await readWork(db, "work")).disposition).toBe("accepted");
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
				await sweepElapsedWorkAttempts(db, {
					now: "2026-10-01T00:09:00.000Z",
				});
			}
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
	it("atomically corrects a design classification only for the fenced implementation attempt", async () => {
		const { db, engine } = await fixture();
		await engine.exec(`
			UPDATE work_items SET work_kind='design' WHERE id='work';
			UPDATE work_attempts SET runtime_state='finished', outcome='succeeded',
				finished_at='2026-10-01T00:01:00.000Z', version=version+1 WHERE id='attempt';
		`);
		const before = await readWork(db, "work");
		const params = {
			...agentCompletion,
			expectedWorkItemVersion: before.version,
			completedAt: afterHandIn,
		};
		await expect(
			completeWorkItem(db, {
				...params,
				reclassifiedImplementationAttemptId: "different",
			}),
		).rejects.toThrow();
		expect(await readWork(db, "work")).toMatchObject({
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
	it.each([
		["recorded at expiry", expiry, caller.sessionId],
		["superseded", at, caller.sessionId],
		["owned by another session", at, "other-session"],
	])(
		"refuses completion from a success %s",
		async (scenario, finishedAt, sessionId) => {
			const { db, engine } = await fixture();
			await db
				.update(workAttempts)
				.set({
					runtimeState: "finished",
					outcome: "succeeded",
					finishedAt,
					version: 2,
				})
				.where(eq(workAttempts.id, caller.attemptId));
			if (scenario === "superseded") {
				await unguarded(engine, () =>
					db.insert(workAttempts).values(
						attemptRow("successor", "work", {
							...successor,
							runtimeState: "expired",
							outcome: "expired",
							finishedAt: expiry,
						}),
					),
				);
			}
			await expect(
				completeWorkItem(db, {
					...agentCompletion,
					actor: { ...agentCompletion.actor, sessionId },
					completedAt: "2026-10-01T00:10:00.000Z",
				}),
			).rejects.toMatchObject({ code: "NOT_READY" });
		},
	);
});
