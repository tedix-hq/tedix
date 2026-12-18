import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	appendMemoryPolicyRevision,
	getMemoryPolicyRevision,
	readMemoryPolicyHeads,
} from "./memory-policy";

const scope = {
	organizationId: "policy-example",
	scopeKind: "workspace" as const,
	scopeId: "workspace-example",
};

for (const store of ["d1", "postgres"] as const)
	describe(`memory policy revisions on ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				db = createDbClient(createD1Facade(sqlite));
				close = () => sqlite.close();
			} else {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				close = fixture.close;
				for (const migration of readMigrationFiles({
					migrationsFolder: fileURLToPath(
						new URL("../../drizzle-pg", import.meta.url),
					),
				}))
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
			}
			for (const id of ["policy-example", "policy-other"])
				await db
					.insert(coreTable(db, organizations))
					.values({ id, name: id, slug: id });
		});
		afterAll(() => close());

		it("appends one revision per number, reads objects back and stays in its organization", async () => {
			const append = (revision: number, retentionDays: number) =>
				appendMemoryPolicyRevision(db, {
					...scope,
					revision,
					overrides: { retentionDays, extraExclusions: ["budget"] },
					changeSummary: null,
					rollbackOfRevisionId: null,
					createdBy: "member-example",
					now: "2026-12-18T10:00:00.000Z",
				});
			const first = await append(1, 30);
			expect(first).not.toBeNull();
			expect(await append(1, 60)).toBeNull();
			await append(2, 45);
			const [head] = await readMemoryPolicyHeads(db, [
				scope,
				{ ...scope, scopeKind: "organization", scopeId: "policy-example" },
			]);
			expect(head).toMatchObject({
				revision: 2,
				overrides: { retentionDays: 45, extraExclusions: ["budget"] },
			});
			expect(typeof head!.overrides).toBe("object");
			expect(
				await getMemoryPolicyRevision(db, {
					...scope,
					revisionId: first!.id,
				}),
			).toMatchObject({ revision: 1, overrides: { retentionDays: 30 } });
			expect(
				await getMemoryPolicyRevision(db, {
					...scope,
					organizationId: "policy-other",
					revisionId: first!.id,
				}),
			).toBeUndefined();
		});
	});
