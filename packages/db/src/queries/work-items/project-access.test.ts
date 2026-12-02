import { describe, expect, it, vi } from "vite-plus/test";
import { createDbClient } from "../../client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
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
});
