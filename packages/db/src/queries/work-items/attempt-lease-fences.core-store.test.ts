import { fileURLToPath } from "node:url";
import type { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { createPGliteFacade } from "../../test/pglite-facade";
import { organizations } from "../../schema/organizations";
import { workAttempts, workItems } from "../../schema/work-items";
import {
	externalAgentPrincipals,
	externalAgentSessions,
} from "../../schema/external-agent-identity";
import { organizationMembers } from "../../schema/organization-members";
import { addWorkItemComment } from "./comments";
import { settleWorkItemAttempt } from "./attempts";
import { completeWorkItem } from "./crud";
import { respondToWorkInteraction } from "./interactions";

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
});
