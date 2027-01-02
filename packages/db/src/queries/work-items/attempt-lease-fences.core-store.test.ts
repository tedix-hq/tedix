import { WORK_ATTEMPT_MESSAGE_BODY_MAX } from "@tedix/api-contract/schemas/work-attempt-steps";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { appendRunnerPolicyRevision } from "../runner-policy";
import { replaceWorkAdmissionSpecification } from "./admission-specifications";
import { listWorkAttemptSteps } from "./attempt-step-reads";
import { settleWorkItemAttempt } from "./attempt-settlement";
import { addWorkItemComment } from "./comments";
import { listWorkItemEvents } from "./events";
import { sendBackWorkHandIn } from "./hand-in";
import { respondToWorkInteraction } from "./interaction-responses";
import { completeCheckedWork } from "./landed-work-close";
import { completeWorkItem } from "./work-item-complete";
import { getWorkItemById } from "./work-item-reads";
import {
	organizationMembers,
	organizations,
} from "../../schema-pg/tables/access";
import {
	externalAgentPrincipals,
	externalAgentSessions,
} from "../../schema-pg/tables/external-agents";
import { workAttempts, workItems } from "../../schema-pg/tables/work";

const at = "2026-11-28T00:00:00.000Z";
const finishedAt = "2026-11-28T00:30:00.000Z";
const expiresAt = "2026-11-28T01:00:00.000Z";
const completedAt = "2026-11-28T00:45:00.000Z";
const actor = {
	type: "external_agent" as const,
	id: "agent",
	sessionId: "session",
	externalSessionKey: "codex:fixture",
};

describe("Work Attempt fences and persistence on Postgres", () => {
	let fixture: Awaited<ReturnType<typeof createMigratedPostgres>>;
	let db: typeof fixture.db;

	beforeAll(async () => {
		fixture = await createMigratedPostgres();
		await fixture.engine.exec("SET session_replication_role = replica");
		db = fixture.db;
		await db.insert(organizations).values({
			id: "org",
			name: "Org",
			slug: "org",
		});
	});
	afterAll(() => fixture?.close());

	const seedWork = async (
		id: string,
		overrides: Partial<typeof workItems.$inferInsert> = {},
	) => {
		await db.insert(workItems).values({
			id,
			orgId: "org",
			title: id,
			disposition: "accepted",
			workKind: "coding",
			createdAt: at,
			acceptedAt: at,
			admissionSpecRevision: "test",
			...overrides,
		});
	};

	const seedAttempt = async (
		workItemId: string,
		runtimeState: "running" | "finished" = "finished",
	) => {
		const identity = {
			orgId: "org",
			workItemId,
			attemptId: `${workItemId}-attempt`,
			executor: { type: actor.type, id: actor.id },
			sessionId: actor.sessionId,
			externalSessionKey: actor.externalSessionKey,
		};
		await db.insert(workAttempts).values({
			id: identity.attemptId,
			orgId: identity.orgId,
			workItemId,
			executorType: actor.type,
			executorId: actor.id,
			executorSessionId: actor.sessionId,
			externalSessionKey: actor.externalSessionKey,
			attemptNumber: 1,
			runtimeState,
			startedAt: at,
			heartbeatAt: at,
			expiresAt,
			...(runtimeState === "finished"
				? { finishedAt, outcome: "succeeded" }
				: {}),
		});
		return identity;
	};

	const eventPayload = async (workItemId: string, eventType: string) => {
		const events = await listWorkItemEvents(db, { orgId: "org", workItemId });
		return events.find((event) => event.eventType === eventType)?.payload;
	};

	it("round-trips approved resource grants as a Postgres JSON array", async () => {
		const id = "work-with-read-grants";
		await seedWork(id);
		const before = (await getWorkItemById(db, id, "org"))!;
		const readGrants = [
			{
				kind: "workspace" as const,
				id: "87e374e8-a3ff-477c-a1ac-bca08b66164f",
			},
		];
		const receipt = await replaceWorkAdmissionSpecification(db, {
			orgId: "org",
			workItemId: id,
			expectedWorkItemVersion: before.version,
			expectedAdmissionSpecRevision: before.admissionSpecRevision,
			specification: { resources: [], budget: null, readGrants },
			now: at,
		});
		expect(receipt.readGrants).toEqual(readGrants);
	});

	it("requires an owner-comment acknowledgment before settlement", async () => {
		const id = "owner-update";
		await seedWork(id, {
			accountableOwnerType: "user",
			accountableOwnerId: "owner",
		});
		const attempt = await seedAttempt(id, "running");
		await db.insert(organizationMembers).values({
			id: "owner-member",
			organizationId: "org",
			userId: "owner",
			email: "owner@example.test",
		});
		await db.insert(externalAgentPrincipals).values({
			id: actor.id,
			organizationId: "org",
			key: "builder",
			displayName: "Builder",
			credentialBindingType: "owner_user",
			credentialBindingId: "owner",
			createdByType: "user",
			createdById: "owner",
		});
		await db.insert(externalAgentSessions).values({
			id: actor.sessionId,
			organizationId: "org",
			principalId: actor.id,
			externalSessionKey: actor.externalSessionKey,
			harness: "codex",
			harnessVersion: "fixture",
			modelProvider: "fixture",
			modelId: "fixture",
			modelVersion: "fixture",
			identitySource: "explicit",
			startedAt: at,
			lastSeenAt: at,
		});
		await fixture.engine.exec("SET session_replication_role = origin");
		try {
			const file = {
				fileId: crypto.randomUUID(),
				filename: "revised-plan.pdf",
				mimeType: "application/pdf",
				size: 500,
			};
			const comment = await addWorkItemComment(db, {
				id: "owner-comment",
				orgId: "org",
				workItemId: id,
				authorType: "user",
				authorId: "owner",
				body: "Use the revised coordination horizon. ".repeat(100),
				metadata: { taskFiles: [file] },
				opensOwnerUpdate: true,
				createdAt: finishedAt,
			});
			expect(comment.metadata).toEqual({ taskFiles: [file] });
			const {
				messages: [message],
			} = await listWorkAttemptSteps(db, {
				orgId: "org",
				workItemId: id,
			});
			expect(message?.body).toContain(file.filename);
			expect(message?.body).toContain(file.fileId);
			expect(message?.body).toContain("coordination_update");
			expect(message!.body.length).toBeLessThanOrEqual(
				WORK_ATTEMPT_MESSAGE_BODY_MAX,
			);
			const params = {
				...attempt,
				outcome: "cancelled" as const,
				settledAt: completedAt,
			};
			await expect(settleWorkItemAttempt(db, params)).rejects.toMatchObject({
				code: "NOT_READY",
			});
			// The same agent under another session does not hold this run.
			await fixture.engine.exec(`INSERT INTO external_agent_sessions
				(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at)
				SELECT 'other',organization_id,principal_id,'codex:other',harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at
				FROM external_agent_sessions WHERE id='${actor.sessionId}'`);
			await expect(
				respondToWorkInteraction(db, {
					id: "other-ack",
					orgId: "org",
					interactionId: "owner-comment",
					expectedVersion: 1,
					responder: {
						...actor,
						sessionId: "other",
						externalSessionKey: "codex:other",
					},
					body: "Read it.",
					responseKind: "coordination_update",
					resolvesRequest: false,
					now: completedAt,
				}),
			).rejects.toMatchObject({
				code: "CONFLICT",
				message: expect.stringContaining("stays unacknowledged"),
			});
			await respondToWorkInteraction(db, {
				id: "owner-ack",
				orgId: "org",
				interactionId: "owner-comment",
				expectedVersion: 1,
				responder: actor,
				body: "Read the revised horizon.",
				responseKind: "coordination_update",
				resolvesRequest: false,
				now: completedAt,
			});
			await expect(settleWorkItemAttempt(db, params)).resolves.toMatchObject({
				attempt: { outcome: "cancelled" },
			});
		} finally {
			await fixture.engine.exec("SET session_replication_role = replica");
		}
	});

	it("stores reviewer feedback and its event payload as JSON objects", async () => {
		const id = "send-back";
		const attemptId = `${id}-attempt`;
		await seedWork(id, {
			reviewPolicy: "approval",
			reviewerType: "user",
			reviewerId: "reviewer",
			handedInAt: finishedAt,
			handedInAttemptId: attemptId,
			dispatchState: "held",
		});
		await seedAttempt(id);
		const item = (await getWorkItemById(db, id, "org"))!;
		const reason = "Show the original invoice.";
		const stored = await sendBackWorkHandIn(db, item, {
			reviewerId: "reviewer",
			expectedVersion: item.version,
			reason,
		});
		expect(stored.metadata?.handInFeedback).toMatchObject({
			reason,
			attemptId,
		});
		expect(await eventPayload(id, "work.hand_in_sent_back")).toMatchObject({
			reason,
			handedInAttemptId: attemptId,
		});
	});

	it("completes without the optional implementation Attempt", async () => {
		await seedWork("plain");
		await seedAttempt("plain");
		await expect(
			completeWorkItem(db, {
				orgId: "org",
				workItemId: "plain",
				actor,
				completedAt,
			}),
		).resolves.toMatchObject({ disposition: "completed" });
	});

	it("reclassifies and completes with the fenced implementation Attempt", async () => {
		await seedWork("design", { workKind: "design" });
		const { attemptId } = await seedAttempt("design");
		await expect(
			completeWorkItem(db, {
				orgId: "org",
				workItemId: "design",
				actor,
				expectedWorkItemVersion: 1,
				reclassifiedImplementationAttemptId: attemptId,
				completedAt,
			}),
		).resolves.toMatchObject({ disposition: "completed", workKind: "coding" });
	});

	it("uses the organization Check policy at hand-in and records manual closeout", async () => {
		const id = "configured-check";
		await seedWork(id, { reviewPolicy: "check", executorId: "codex" });
		const attempt = await seedAttempt(id, "running");
		await appendRunnerPolicyRevision(db, {
			organizationId: "org",
			expectedRevision: 0,
			policy: {
				...platformRunnerPolicy,
				checks: {
					required: false,
					deadlineHours: 6,
					maxRounds: 2,
					differentModel: false,
					waitForDeploy: false,
				},
			},
			updatedAt: at,
			updatedBy: "owner",
		});
		const { workItem } = await settleWorkItemAttempt(db, {
			...attempt,
			outcome: "succeeded",
			settledAt: finishedAt,
		});
		expect(workItem).toMatchObject({
			reviewDueAt: "2026-11-28T06:30:00.000Z",
			metadata: { reviewMaxRounds: 2 },
		});
		const note = "Verified directly.";
		await expect(
			completeCheckedWork(db, workItem, "owner", note, completedAt),
		).resolves.toMatchObject({ disposition: "completed" });
		expect(
			await getWorkItemById(db, workItem.reviewWorkItemId!, "org"),
		).toMatchObject({
			disposition: "completed",
		});
		expect(await eventPayload(id, "work.completed")).toMatchObject({
			reason: note,
			completion: "review_override",
		});
	});
});
