import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { hasProjectWorkItemReference } from "./project-access";

describe("project Work reference lookup", () => {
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
