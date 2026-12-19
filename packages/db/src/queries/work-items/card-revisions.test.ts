import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { appendCardRevision, listCardRevisions } from "./card-revisions";
import { addWorkItemComment } from "./comments";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES ('org','Fictional','fictional'),('foreign','Other','other');
		INSERT INTO users(id,email) VALUES ('person','person@example.test');
		INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role,status)
		VALUES ('member','org','person','person','person@example.test','member','active');
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES ('agent','org','Agent','agent','active');
		INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision)
		VALUES ('work','org','Draft','2026-01-01T00:00:00.000Z','test');
		INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
		VALUES ('card','org','work','question','Draft','Original','tedi','agent','user','person','2026-01-01T00:00:00.000Z');
	`);
	return { db, engine };
}
const base = {
	orgId: "org",
	requestId: "card",
	expectedVersion: 1,
	expectedRevision: 0,
	body: "Original",
	cause: "initial" as const,
	actorType: "tedi",
	actorId: "agent",
};
it("keeps immutable texts, CAS-fences rewrites, updates the same card, and commits one personal training pair", async () => {
	const { db, engine } = await fixture();
	expect(
		await appendCardRevision(db, { ...base, orgId: "foreign" }),
	).toBeNull();
	await appendCardRevision(db, base);
	const rewrite = {
		...base,
		expectedRevision: 1,
		body: "A warmer draft",
		cause: "agent_rewrite" as const,
		instruction: "Make it warmer",
		responseId: "feedback",
	};
	const writes = await Promise.all([
		appendCardRevision(db, rewrite),
		appendCardRevision(db, { ...rewrite, body: "Concurrent draft" }),
	]);
	expect(writes.filter(Boolean)).toHaveLength(1);
	expect(
		(await listCardRevisions(db, "org", "card")).map((row) => row.body),
	).toEqual(["Original", "A warmer draft"]);
	expect(
		(
			await engine.query(
				"SELECT version::int, metadata->>'cardContent' AS body FROM work_interactions WHERE id='card'",
			)
		).rows,
	).toEqual([{ version: 2, body: "A warmer draft" }]);
	const {
		rows: [event],
	} = await engine.query(
		"SELECT scope_kind,scope_id,metadata FROM learning_interaction_events",
	);
	expect(event).toMatchObject({ scope_kind: "personal", scope_id: "person" });
	expect(event?.metadata).toMatchObject({
		before: "Original",
		after: "A warmer draft",
		instruction: "Make it warmer",
		responseId: "feedback",
	});
	expect(
		await appendCardRevision(db, {
			...rewrite,
			expectedVersion: 1,
			expectedRevision: 2,
		}),
	).toBeNull();
	expect(
		await appendCardRevision(db, {
			...rewrite,
			expectedVersion: 2,
			expectedRevision: 2,
			body: "Original",
			cause: "restore",
		}),
	).not.toBeNull();
	expect(
		(await listCardRevisions(db, "org", "card")).map((row) => row.revision),
	).toEqual([1, 2, 3]);
	expect(await listCardRevisions(db, "foreign", "card")).toEqual([]);
});
it("refuses secrets before writing revisions or Work comments", async () => {
	const { db, engine } = await fixture();
	const body = "fc-" + "fictional".repeat(5);
	await expect(appendCardRevision(db, { ...base, body })).rejects.toThrow(
		"use connection settings",
	);
	await expect(
		addWorkItemComment(db, {
			id: "comment",
			orgId: "org",
			workItemId: "work",
			authorType: "user",
			authorId: "person",
			body,
			createdAt: new Date().toISOString(),
		}),
	).rejects.toThrow("use connection settings");
	expect(await listCardRevisions(db, "org", "card")).toEqual([]);
	expect(
		(await engine.query("SELECT id FROM work_item_comments")).rows,
	).toEqual([]);
});
