import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { createPGliteFacade } from "../../test/pglite-facade";
import { organizations } from "../../schema/organizations";
import { workAttempts, workItems } from "../../schema/work-items";
import { completeWorkItem } from "./crud";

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
