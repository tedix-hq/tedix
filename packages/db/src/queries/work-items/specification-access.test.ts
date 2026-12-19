import { expect, it, type TestContext } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { createWorkItem } from "./work-item-create";
import { isWorkItemCreator } from "./specification-access";

async function fixture({ onTestFinished }: TestContext) {
	const store = await createMigratedPostgres();
	onTestFinished(store.close);
	await store.engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES('org','Org','org')",
	);
	return store;
}

it("attributes creation atomically and never trusts caller metadata or a foreign actor", async (context) => {
	const { db } = await fixture(context);
	await createWorkItem(db, {
		id: "work",
		orgId: "org",
		title: "Task",
		createdBy: { type: "user", id: "member" },
		metadata: { createdBy: "other" },
		createdAt: "2026-10-19T00:00:00Z",
	});
	expect(
		await isWorkItemCreator(db, {
			orgId: "org",
			workItemId: "work",
			userId: "member",
		}),
	).toBe(true);
	expect(
		await isWorkItemCreator(db, {
			orgId: "org",
			workItemId: "work",
			userId: "other",
		}),
	).toBe(false);
	expect(
		await isWorkItemCreator(db, {
			orgId: "foreign",
			workItemId: "work",
			userId: "member",
		}),
	).toBe(false);
});

it("rolls back the Work insert if trusted attribution cannot be recorded", async (context) => {
	const { engine, db } = await fixture(context);
	await engine.exec(`
		CREATE FUNCTION reject_creation() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			RAISE EXCEPTION 'event unavailable';
		END
		$$;
		CREATE TRIGGER reject_creation BEFORE INSERT ON work_events
			FOR EACH ROW EXECUTE FUNCTION reject_creation();
	`);
	await expect(
		createWorkItem(db, {
			id: "work",
			orgId: "org",
			title: "Task",
			createdBy: { type: "user", id: "member" },
			createdAt: "2026-10-19T00:00:00Z",
		}),
	).rejects.toThrow("event unavailable");
	expect((await engine.query("TABLE work_items")).rows).toEqual([]);
});
