import { fileURLToPath } from "node:url";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { appendRunnerPolicyRevision } from "../runner-policy";
import { sendBackWorkHandIn } from "./hand-in";
import { completeCheckedWork } from "@tedix/db/queries/work-items/landed-work-close";
import type { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { createPGliteFacade } from "../../test/pglite-facade";
import { organizations } from "../../schema/organizations";
import { workAttempts } from "../../schema/work-attempts";
import { workEvents } from "../../schema/work-events";
import { workItems } from "../../schema/work-items";
import {
	externalAgentPrincipals,
	externalAgentSessions,
} from "../../schema/external-agent-identity";
import { organizationMembers } from "../../schema/organization-members";
import { addWorkItemComment } from "./comments";
import { replaceWorkAdmissionSpecification } from "./admission-specifications";
import { settleWorkItemAttempt } from "./attempt-settlement";
import { completeWorkItem } from "./work-item-complete";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { respondToWorkInteraction } from "./interaction-responses";

const at = "2026-11-28T00:00:00.000Z";
const finishedAt = "2026-11-28T00:30:00.000Z";
const expiresAt = "2026-11-28T01:00:00.000Z";
const completedAt = "2026-11-28T00:45:00.000Z";
const actor = {
	type: "external_agent" as const,
	id: "agent",
	sessionId: "session",
};

describe("Work completion attempt fence on postgres", () => {
	let db: DbQueryClient;
	let engine: PGlite;
	let close: () => unknown;
	beforeAll(async () => {
		const fixture = await createPGliteFacade();
		for (const migration of readMigrationFiles({
			migrationsFolder: fileURLToPath(
				new URL("../../../drizzle-pg", import.meta.url),
			),
		}))
			for (const ddl of migration.sql) await fixture.engine.exec(ddl);
		await fixture.engine.exec("SET session_replication_role = replica");
		db = fixture.db;
		engine = fixture.engine;
		close = fixture.close;
		await db.insert(coreTable(db, organizations)).values({
			id: "org",
			name: "Org",
			slug: "org",
		});
	});
	afterAll(() => close());

	const seed = async (id: string, workKind: "coding" | "design" = "coding") => {
		const attemptId = `${id}-attempt`;
		await db.insert(coreTable(db, workItems)).values({
			id,
			orgId: "org",
			title: id,
			disposition: "accepted",
			workKind,
			createdAt: at,
			acceptedAt: at,
		});
		await db.insert(coreTable(db, workAttempts)).values({
			id: attemptId,
			orgId: "org",
			workItemId: id,
			executorType: "external_agent",
			executorId: actor.id,
			executorSessionId: actor.sessionId,
			externalSessionKey: `codex:${id}`,
			attemptNumber: 1,
			runtimeState: "finished",
			outcome: "succeeded",
			startedAt: at,
			heartbeatAt: at,
			expiresAt,
			finishedAt,
		});
		return attemptId;
	};

	it("round-trips approved resource grants as a Postgres JSON array", async () => {
		const id = "work-with-read-grants";
		await seed(id);
		const before = await getWorkItemById(db, id, "org");
		expect(before).toBeDefined();
		const readGrants = [
			{
				kind: "workspace" as const,
				id: "87e374e8-a3ff-477c-a1ac-bca08b66164f",
			},
		];
		const receipt = await replaceWorkAdmissionSpecification(db, {
			orgId: "org",
			workItemId: id,
			expectedWorkItemVersion: before!.version,
			expectedAdmissionSpecRevision: before!.admissionSpecRevision,
			specification: { resources: [], budget: null, readGrants },
			now: at,
		});
		expect(receipt.readGrants).toEqual(readGrants);
	});

	it("requires an owner-comment acknowledgment through the postgres query path", async () => {
		const id = "owner-update";
		const attemptId = await seed(id);
		await db
			.update(coreTable(db, workItems))
			.set({ accountableOwnerType: "user", accountableOwnerId: "owner" })
			.where(eq(coreTable(db, workItems).id, id));
		await db
			.update(coreTable(db, workAttempts))
			.set({ runtimeState: "running", outcome: null, finishedAt: null })
			.where(eq(coreTable(db, workAttempts).id, attemptId));
		await db.insert(coreTable(db, organizationMembers)).values({
			id: "owner-member",
			organizationId: "org",
			userId: "owner",
			descopeUserId: "owner",
			email: "owner@example.test",
		});
		await db.insert(coreTable(db, externalAgentPrincipals)).values({
			id: actor.id,
			organizationId: "org",
			key: "builder",
			displayName: "Builder",
			credentialBindingType: "owner_user",
			credentialBindingId: "owner",
			createdByType: "user",
			createdById: "owner",
		});
		await db.insert(coreTable(db, externalAgentSessions)).values({
			id: actor.sessionId,
			organizationId: "org",
			principalId: actor.id,
			externalSessionKey: `codex:${id}`,
			harness: "codex",
			harnessVersion: "fixture",
			modelProvider: "fixture",
			modelId: "fixture",
			modelVersion: "fixture",
			identitySource: "explicit",
			startedAt: at,
			lastSeenAt: at,
		});
		await engine.exec("SET session_replication_role = origin");
		try {
			await addWorkItemComment(db, {
				id: "owner-comment",
				orgId: "org",
				workItemId: id,
				authorType: "user",
				authorId: "owner",
				body: "Use the revised coordination horizon.",
				createdAt: finishedAt,
			});
			const params = {
				orgId: "org",
				workItemId: id,
				attemptId,
				executor: { type: "external_agent" as const, id: actor.id },
				sessionId: actor.sessionId,
				externalSessionKey: `codex:${id}`,
				outcome: "cancelled" as const,
				settledAt: completedAt,
			};
			await expect(settleWorkItemAttempt(db, params)).rejects.toMatchObject({
				code: "NOT_READY",
			});
			await respondToWorkInteraction(db, {
				id: "owner-ack",
				orgId: "org",
				interactionId: "owner-comment",
				expectedVersion: 1,
				responder: { ...actor, externalSessionKey: `codex:${id}` },
				body: "Read the revised horizon.",
				responseKind: "coordination_update",
				resolvesRequest: false,
				now: completedAt,
			});
			await expect(settleWorkItemAttempt(db, params)).resolves.toMatchObject({
				attempt: { outcome: "cancelled" },
			});
		} finally {
			await engine.exec("SET session_replication_role = replica");
		}
	});

	it("stores reviewer feedback and its event payload as JSON objects", async () => {
		const id = "send-back";
		const attemptId = await seed(id);
		const items = coreTable(db, workItems);
		await db
			.update(items)
			.set({
				reviewPolicy: "approval",
				reviewerType: "user",
				reviewerId: "reviewer",
				handedInAt: finishedAt,
				handedInAttemptId: attemptId,
				dispatchState: "held",
			})
			.where(eq(items.id, id));
		const item = (await getWorkItemById(db, id))!;
		const reason = "Show the original invoice.";
		await sendBackWorkHandIn(db, item, {
			reviewerId: "reviewer",
			expectedVersion: item.version,
			reason,
		});
		const stored = (await getWorkItemById(db, id))!;
		expect(stored.metadata?.handInFeedback).toMatchObject({
			reason,
			attemptId,
		});
		const events = coreTable(db, workEvents);
		const [event] = await db
			.select()
			.from(events)
			.where(eq(events.workItemId, id));
		expect(event?.payload).toMatchObject({
			reason,
			handedInAttemptId: attemptId,
		});
	});

	it("completes without the optional implementation Attempt", async () => {
		await seed("plain");
		await expect(
			completeWorkItem(db, {
				orgId: "org",
				workItemId: "plain",
				actor,
				completedAt,
			}),
		).resolves.toMatchObject({ disposition: "completed", version: 2 });
	});

	it("completes with the fenced implementation Attempt", async () => {
		const attemptId = await seed("design", "design");
		await expect(
			completeWorkItem(db, {
				orgId: "org",
				workItemId: "design",
				actor,
				expectedWorkItemVersion: 1,
				reclassifiedImplementationAttemptId: attemptId,
				completedAt,
			}),
		).resolves.toMatchObject({
			disposition: "completed",
			workKind: "coding",
			version: 2,
		});
	});
	it("uses an organization policy revision at hand-in and records manual closeout in Postgres", async () => {
		const id = "configured-check";
		const attemptId = await seed(id);
		const items = coreTable(db, workItems);
		const attempts = coreTable(db, workAttempts);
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
		await db
			.update(items)
			.set({ reviewPolicy: "check", executorId: "codex" })
			.where(eq(items.id, id));
		await db
			.update(attempts)
			.set({ runtimeState: "running", outcome: null, finishedAt: null })
			.where(eq(attempts.id, attemptId));
		const result = await settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: id,
			attemptId,
			executor: { type: "external_agent", id: actor.id },
			sessionId: actor.sessionId,
			externalSessionKey: `codex:${id}`,
			outcome: "succeeded",
			settledAt: finishedAt,
		});
		expect(result.workItem).toMatchObject({
			disposition: "accepted",
			reviewDueAt: "2026-11-28T06:30:00.000Z",
			metadata: { reviewMaxRounds: 2 },
		});
		const [check] = await db
			.select()
			.from(items)
			.where(eq(items.id, result.workItem.reviewWorkItemId!));
		expect(check).toMatchObject({ metadata: { reviewExcludedLane: null } });
		expect(check?.description).toContain(
			"does not automatically wait for Ship",
		);
		await expect(
			completeCheckedWork(
				db,
				result.workItem,
				"owner",
				"Verified directly.",
				completedAt,
			),
		).resolves.toMatchObject({ disposition: "completed" });
		const [closed] = await db
			.select()
			.from(items)
			.where(eq(items.id, check!.id));
		expect(closed).toMatchObject({ disposition: "completed" });
		const events = coreTable(db, workEvents);
		const history = await db
			.select({ payload: events.payload })
			.from(events)
			.where(eq(events.workItemId, id));
		expect(history).toContainEqual({
			payload: expect.objectContaining({
				reason: "Verified directly.",
				completion: "review_override",
				workItemVersion: result.workItem.version + 1,
			}),
		});
	});
});
