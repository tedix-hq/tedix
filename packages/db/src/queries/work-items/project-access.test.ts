import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { createDbClient } from "../../client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createMigratedPostgres } from "../../test/test-postgres";
import { hasProjectWorkItemReference } from "./project-access";

describe("project Work reference lookup", () => {
	it.each([false, true])(
		"checks a discovery-sized ID set within its latency budget (private reference: %s)",
		async (includesPrivate) => {
			vi.useFakeTimers();
			const sqlite = createMigratedSqlite({ foreignKeys: false });
			try {
				const privateId = `private-'\"-work`;
				sqlite
					.prepare(
						"INSERT INTO work_items(id,org_id,project_id,title,admission_spec_revision,created_at) VALUES (?, ?, ?, 'Private', 'test', '2026-10-01')",
					)
					.run(privateId, "fictional-org", "private-project");
				const db = createDbClient(
					createD1Facade(sqlite, {
						onPrepare: () => {
							// Charge 250ms per D1 round trip without relying on host speed.
							vi.advanceTimersByTime(250);
						},
					}),
				);
				const ids = Array.from({ length: 1900 }, (_, index) => `tool-${index}`);
				if (includesPrivate) ids.push(privateId);
				const start = Date.now();
				expect(
					await hasProjectWorkItemReference(db, {
						orgId: "fictional-org",
						projectId: "private-project",
						ids,
					}),
				).toBe(includesPrivate);
				expect(Date.now() - start).toBeLessThan(1000);
			} finally {
				vi.useRealTimers();
			}
		},
	);
	it("finds references beyond the D1 parameter chunk and respects both scopes", async () => {
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		onTestFinished(() => sqlite.close());
		sqlite.exec(
			"INSERT INTO work_items(id,org_id,project_id,title,admission_spec_revision,created_at) VALUES ('private-work', 'fictional-org', 'private-project', 'Private', 'test', '2026-10-01')",
		);
		const db = createDbClient(createD1Facade(sqlite));
		const ids = [
			...Array.from({ length: 105 }, (_, n) => `ordinary-${n}`),
			"private-work",
		];
		expect(
			await hasProjectWorkItemReference(db, {
				orgId: "fictional-org",
				projectId: "private-project",
				ids,
			}),
		).toBe(true);
		expect(
			await hasProjectWorkItemReference(db, {
				orgId: "another-org",
				projectId: "private-project",
				ids,
			}),
		).toBe(false);
		expect(
			await hasProjectWorkItemReference(db, {
				orgId: "fictional-org",
				projectId: "another-project",
				ids,
			}),
		).toBe(false);
		expect(
			await hasProjectWorkItemReference(db, {
				orgId: "fictional-org",
				projectId: "private-project",
				ids: [],
			}),
		).toBe(false);
	});

	it("finds a bound Postgres reference in a large ID set only for its tenant and project", async () => {
		const { db, engine, close } = await createMigratedPostgres();
		onTestFinished(close);
		const privateId = `private-'\"-work`;
		await engine.exec(`
			INSERT INTO organizations (id,name,slug)
			VALUES ('org','Org','org'), ('another-org','Another org','another-org');
			INSERT INTO projects (id,org_id,key,name,created_at)
			VALUES ('private-project','org','PRIVATE','Private','2026-10-01'),
			       ('other-project','org','OTHER','Other','2026-10-01'),
			       ('foreign-project','another-org','FOREIGN','Foreign','2026-10-01');
		`);
		await engine.query(
			`INSERT INTO work_items (id,org_id,project_id,title,admission_spec_revision,created_at)
			VALUES ($1,'org','private-project','Private','test','2026-10-01')`,
			[privateId],
		);
		const input = {
			orgId: "org",
			projectId: "private-project",
			ids: [
				...Array.from({ length: 1900 }, (_, n) => `ordinary-${n}`),
				privateId,
			],
		};
		await expect(hasProjectWorkItemReference(db, input)).resolves.toBe(true);
		await expect(
			hasProjectWorkItemReference(db, { ...input, orgId: "another-org" }),
		).resolves.toBe(false);
		await expect(
			hasProjectWorkItemReference(db, { ...input, projectId: "other-project" }),
		).resolves.toBe(false);
		await expect(
			hasProjectWorkItemReference(db, { ...input, ids: [] }),
		).resolves.toBe(false);
	});
});
