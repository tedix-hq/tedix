import { eq, sql } from "drizzle-orm";
import { expect, it, onTestFinished } from "vite-plus/test";
import { workItemRelations, workItems } from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import { createMigratedPostgres } from "../../test/test-postgres";
import { askAboutEndedPrerequisites } from "./ended-prerequisites";
import { respondToWorkInteraction } from "./interaction-responses";
import { buildWorkRunBlockStatements } from "./run-block-statements";
import { getWorkRunBlockWait } from "./run-block-waits";
import { groupSharedWaits } from "./shared-waits";

const at = "2026-10-01T00:01:00.000Z";
const later = "2026-10-01T00:02:00.000Z";
const needed = "11111111-1111-4111-8111-111111111111";
const behind = "22222222-2222-4222-8222-222222222222";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,slug,name) VALUES ('org','org','Example');
		INSERT INTO users (id,email) VALUES ('owner','owner@example.test');
		INSERT INTO organization_members (id,organization_id,user_id,email,role,status)
		VALUES ('member','org','owner','owner@example.test','owner','active');
		INSERT INTO tedis (id,organization_id,owner_user_id,name,slug,status) VALUES ('helper','org','owner','Helper','helper','active');
	`);
	const task = async (id: string, title = id) => {
		await db.insert(workItems).values({
			id,
			orgId: "org",
			title,
			disposition: "accepted",
			admissionSpecRevision: `${id}-revision`,
			accountableOwnerType: "user",
			accountableOwnerId: "owner",
			stewardType: "tedi",
			stewardId: "helper",
			createdAt: at,
		});
	};
	const read = async (id: string) =>
		(await db.select().from(workItems).where(eq(workItems.id, id)))[0]!;
	const open = () =>
		db
			.select()
			.from(workInteractions)
			.where(eq(workInteractions.status, "open"));
	const block = async (id: string, capability: string) => {
		const statements = await buildWorkRunBlockStatements(db, {
			item: await read(id),
			attempt: { id: `${id}-attempt`, startedAt: at } as never,
			block: { kind: "capability", capability },
			settledAt: at,
			winner: sql`true`,
		});
		await db.batch(statements as never);
	};
	return { db, task, read, open, block };
}

it("asks one question for tasks missing the same thing and one answer restarts them", async () => {
	const { db, task, open, block } = await fixture();
	await task("first", "Check billing totals");
	await task("second", "Check the invoice export");
	await block("first", "test credits");
	expect(await groupSharedWaits(db, "org", at)).toBe(0);
	await block("second", "Test credits");
	expect(await groupSharedWaits(db, "org", at)).toBe(2);
	expect(await groupSharedWaits(db, "org", at)).toBe(0);
	const [question, ...others] = await open();
	expect(others).toEqual([]);
	expect(question!.prompt).toContain("Check billing totals");
	expect(question!.prompt).toContain("Check the invoice export");

	// A third task replaces the question with one that lists all three.
	await task("third", "Check the search page");
	await block("third", "test credits");
	expect(await groupSharedWaits(db, "org", at)).toBe(3);
	const [grown, ...rest] = await open();
	expect(rest).toEqual([]);
	expect(grown!.prompt).toContain("Check the search page");

	await respondToWorkInteraction(db, {
		id: "reply",
		orgId: "org",
		interactionId: grown!.id,
		expectedVersion: grown!.version,
		responder: { type: "tedi", id: "helper" },
		responseKind: "handoff_accepted",
		body: "The credits are back.",
		resolvesRequest: true,
		now: later,
	});
	for (const id of ["first", "second", "third"])
		expect(await getWorkRunBlockWait(db, "org", id, later)).toBeNull();
});

it("asks the owner once to close or change the task behind a cancelled prerequisite", async () => {
	const { db, task, read, open } = await fixture();
	await task(needed, "Set up the fixture");
	await task(behind, "Verify against the fixture");
	await db.insert(workItemRelations).values({
		id: "edge",
		orgId: "org",
		fromWorkItemId: needed,
		toWorkItemId: behind,
		relationType: "blocks",
		createdAt: at,
	});
	expect(await askAboutEndedPrerequisites(db, "org", at)).toBe(0);
	await db
		.update(workItems)
		.set({ disposition: "cancelled", cancelledAt: at })
		.where(eq(workItems.id, needed));
	expect(await askAboutEndedPrerequisites(db, "org", later)).toBe(1);
	expect(await askAboutEndedPrerequisites(db, "org", later)).toBe(0);
	const [question, ...others] = await open();
	expect(others).toEqual([]);
	expect(question).toMatchObject({
		workItemId: behind,
		targetType: "user",
		targetId: "owner",
	});
	expect(question!.prompt).toContain("was cancelled");
	// Nothing is cancelled, and no run starts while the question stands.
	expect((await read(behind)).disposition).toBe("accepted");
	expect(await getWorkRunBlockWait(db, "org", behind, later)).toContain(
		"close or change",
	);
	await db
		.update(workItems)
		.set({ version: 2 })
		.where(eq(workItems.id, behind));
	expect(await getWorkRunBlockWait(db, "org", behind, later)).toBeNull();
});
