import { expect, it } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";

it("retains reviewer assignments while omitting their retired stored lease", async ({
	onTestFinished,
}) => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('org','Example','example');
		INSERT INTO work_items(id,org_id,title,admission_spec_revision,created_at,reviewer_type,reviewer_id,reviewer_lease_expires_at)
		VALUES('work','org','Historical work','test','2026-11-01T00:00:00.000Z','tedi','old-reviewer','2026-11-02T00:00:00.000Z');
	`);
	const updated = await updateWorkItemSpecification(db, {
		orgId: "org",
		workItemId: "work",
		actor: { type: "user", id: "owner" },
		title: "Current work",
	});
	const item = await getWorkItemById(db, "work", "org");
	const page = await listWorkItemsPage(db, { orgId: "org" });
	for (const row of [item, updated, ...page.data]) {
		expect(row).toMatchObject({ id: "work", title: "Current work" });
		expect(row).toMatchObject({
			reviewerType: "tedi",
			reviewerId: "old-reviewer",
		});
		expect(row).not.toHaveProperty("reviewerLeaseExpiresAt");
	}
	expect(
		(
			await engine.query(
				"SELECT reviewer_type,reviewer_id,reviewer_lease_expires_at FROM work_items WHERE id='work'",
			)
		).rows[0],
	).toEqual({
		reviewer_type: "tedi",
		reviewer_id: "old-reviewer",
		reviewer_lease_expires_at: "2026-11-02T00:00:00.000Z",
	});
});
