import { createMigratedPostgres } from "../test/test-postgres";
import { coreTable } from "../core-store/client";
import { desc, eq, sql } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { projects } from "../schema/projects";
import { workItems } from "../schema/work-items";
import * as support from "./support/tickets";
import { repairSupportWorkPurpose } from "./support/work-purpose";
import { hasActivePurposeContext } from "./work-items/purpose";

const now = "2026-10-17T10:00:00.000Z";
async function fixture() {
	const result = await createMigratedPostgres();
	onTestFinished(result.close);
	await result.engine.exec(`
 INSERT INTO organizations (id, name, slug) VALUES ('tenant-a', 'Tenant', 'tenant'), ('platform', 'Platform', 'platform');
 INSERT INTO projects (id, org_id, key, name, created_at, updated_at) VALUES
 ('project-a', 'tenant-a', 'SUPPORT', 'Support', '${now}', '${now}'), ('platform-project', 'platform', 'SUPPORT', 'Support', '${now}', '${now}');
 INSERT INTO tedis (id, organization_id, name, slug) VALUES ('support-tedi', 'platform', 'Support', 'support');
 `);
	return result;
}
function ticket() {
	return {
		id: "ticket-a",
		orgId: "tenant-a",
		platformOrgId: "platform",
		reporterKey: "user:alice",
		idempotencyKey: "first-report",
		workItemId: "source-a",
		mirrorWorkItemId: "mirror-a",
		projectId: "project-a",
		report: {
			title: "Cannot connect",
			expected: "Connect",
			actual: "Error",
			steps: "",
			impact: "Blocked",
			page: "/apps",
			lastError: "E_TEST",
			observedAt: now,
			origin: "agent" as const,
			language: "en" as const,
			diagnosticRefs: [],
		},
		consentReference: "user-approved-preview",
		payloadDigest: "digest",
		nextUpdateDue: now,
		createdAt: now,
		updatedAt: now,
	};
}
const alice = { type: "user" as const, id: "alice" };
describe("Support bridge persistence", () => {
	it("keeps unowned work in triage until resolution without closing another ticket", async () => {
		const { db } = await fixture();
		const source = async (id: string) =>
			(
				await db
					.select({
						disposition: workItems.disposition,
						projectId: workItems.projectId,
						acceptedAt: workItems.acceptedAt,
					})
					.from(coreTable(db, workItems))
					.where(eq(workItems.id, id))
			)[0];
		await support.createSupportTicket(db, ticket(), alice);
		const unowned = await support.createSupportTicket(
			db,
			{
				...ticket(),
				id: "ticket-b",
				idempotencyKey: "second-report",
				reporterKey: "apikey:key-1",
				workItemId: "source-b",
				mirrorWorkItemId: "mirror-b",
			},
			null,
		);
		expect(await source("source-a")).toEqual({
			disposition: "accepted",
			projectId: "project-a",
			acceptedAt: now,
		});
		expect(await source("source-b")).toEqual({
			disposition: "proposed",
			projectId: "project-a",
			acceptedAt: null,
		});
		const followUp = await support.updateSupportTicket(db, unowned!, {
			key: "follow-up",
			actorId: "key-1",
			actorType: "system",
			now,
			patch: { status: "received" },
			commentId: "comment-follow-up",
			commentBody: "More detail",
			publicComment: true,
			eventId: "event-follow-up",
		});
		expect((await source("source-b"))?.disposition).toBe("proposed");
		await support.updateSupportTicket(db, followUp!, {
			key: "resolve",
			actorId: "key-1",
			actorType: "system",
			now,
			patch: { status: "resolved" },
			commentId: "comment-resolve",
			commentBody: "Works now",
			publicComment: true,
			eventId: "event-resolve",
		});
		expect((await source("source-b"))?.disposition).toBe("completed");
		expect((await source("source-a"))?.disposition).toBe("accepted");
	});
	it("scopes access, delivers one mirror on retry and rejects stale drafts without side effects", async () => {
		const { db, engine } = await fixture(),
			input = ticket();
		await support.createSupportTicket(db, input, alice);
		const source = (await support.createSupportTicket(db, input, alice))!;
		expect(await support.getSupportTicket(db, "tenant-b", input.id)).toBeNull();
		expect(
			await support.getSupportTicket(db, input.orgId, input.id, "user:bob"),
		).toBeNull();
		expect(source.mirrorDelivery).toBe("pending");
		const works = () => db.select().from(coreTable(db, workItems));
		expect(await works()).toMatchObject([{ id: input.workItemId }]);
		for (let i = 0; i < 2; i++)
			await support.deliverSupportMirror(db, source, {
				projectId: "platform-project",
				tediId: "support-tedi",
				eventId: "wake-1",
				now,
			});
		const delivered = await works();
		expect(delivered).toHaveLength(2);
		for (const work of delivered)
			expect(hasActivePurposeContext(work, now)).toBe(true);
		const events = async () =>
			(await engine.query("SELECT id FROM work_events ORDER BY id")).rows;
		expect(await events()).toEqual([{ id: "wake-1" }]);
		const row = (await support.getStaffSupportTicket(
			db,
			"platform",
			input.id,
		))!;
		expect(row.mirrorDelivery).toBe("delivered");
		expect(
			await support.getStaffSupportTicket(db, "tenant-b", input.id),
		).toBeNull();

		const draft = {
			key: "draft-1",
			actorId: "support-tedi",
			actorType: "tedi" as const,
			now,
			patch: {
				draft: {
					body: "Try reconnecting",
					evidence: ["docs:connect"],
					nextStep: "Retest",
				},
				status: "answered" as const,
			},
			commentId: "comment-1",
			commentBody: "Private draft",
			eventId: "event-1",
		};
		const updated = await support.updateSupportTicket(db, row, draft);
		expect(updated?.publicUpdates).toEqual([]);
		expect(
			await support.updateSupportTicket(db, row, {
				...draft,
				key: "competing",
				commentId: "comment-2",
				eventId: "event-2",
			}),
		).toBeNull();
		expect(await support.updateSupportTicket(db, updated!, draft)).toEqual(
			updated,
		);
		expect(
			(await engine.query("SELECT work_item_id, body FROM work_item_comments"))
				.rows,
		).toEqual([
			{ work_item_id: input.mirrorWorkItemId, body: draft.commentBody },
		]);
		expect(await events()).toEqual([{ id: draft.eventId }, { id: "wake-1" }]);
	});
	it("inherits project objectives and atomically repairs the original missing purpose once", async () => {
		const { db, engine } = await fixture(),
			input = ticket();
		await engine.exec(`
 INSERT INTO tedi_objectives (id, org_id, accountable_owner_type, accountable_owner_id, title, created_at, updated_at) VALUES
 ('tenant-objective','tenant-a','user','alice','Support','${now}','${now}'), ('platform-objective','platform','user','alice','Support','${now}','${now}');
 `);
		await db
			.insert(coreTable(db, projects))
			.values([
				{
					id: input.projectId,
					orgId: input.orgId,
					key: "SUPPORT",
					name: "Support",
					objectiveId: "tenant-objective",
					createdAt: now,
					updatedAt: now,
				},
				{
					id: "platform-project",
					orgId: input.platformOrgId,
					key: "SUPPORT",
					name: "Support",
					objectiveId: "platform-objective",
					createdAt: now,
					updatedAt: now,
				},
			])
			.onConflictDoUpdate({
				target: projects.id,
				set: { objectiveId: sql`excluded.objective_id` },
			});
		await support.createSupportTicket(db, input, alice);
		const row = (await support.getSupportTicket(db, input.orgId, input.id))!;
		await support.deliverSupportMirror(db, row, {
			projectId: "platform-project",
			tediId: "support-tedi",
			eventId: "wake-1",
			now,
		});
		const expected = [
			{
				id: input.workItemId,
				workClass: "objective",
				objectiveId: "tenant-objective",
				purposeExceptionExpiresAt: null,
			},
			{
				id: input.mirrorWorkItemId,
				workClass: "objective",
				objectiveId: "platform-objective",
				purposeExceptionExpiresAt: null,
			},
		];
		const works = () =>
			db
				.select({
					id: workItems.id,
					workClass: workItems.workClass,
					objectiveId: workItems.objectiveId,
					purposeExceptionExpiresAt: workItems.purposeExceptionExpiresAt,
				})
				.from(coreTable(db, workItems))
				.orderBy(desc(workItems.id));
		expect(await works()).toEqual(expected);
		await engine.exec(
			"UPDATE work_items SET work_class='maintenance', objective_id=NULL, purpose_exception_expires_at=NULL",
		);
		const repair = {
			sourceEventId: "repair-source",
			mirrorEventId: "repair-mirror",
			now,
		};
		await engine.exec(
			`CREATE FUNCTION fail_write() RETURNS trigger LANGUAGE plpgsql AS $body$
 BEGIN RAISE EXCEPTION 'test failure'; END; $body$;
 CREATE TRIGGER reject_purpose_event BEFORE INSERT ON work_events FOR EACH ROW EXECUTE FUNCTION fail_write();`,
		);
		await expect(repairSupportWorkPurpose(db, row, repair)).rejects.toThrow(
			"test failure",
		);
		expect(
			(await works()).every((work) => !hasActivePurposeContext(work, now)),
		).toBe(true);
		await engine.exec("DROP TRIGGER reject_purpose_event ON work_events");
		await repairSupportWorkPurpose(db, row, repair);
		await repairSupportWorkPurpose(db, row, repair);
		expect(await works()).toEqual(expected);
		expect(
			(await engine.query("SELECT count(*)::int AS n FROM work_events"))
				.rows[0],
		).toEqual({
			n: 3,
		});
		expect(
			(await engine.query("SELECT version::int FROM work_items ORDER BY id"))
				.rows,
		).toEqual([{ version: 2 }, { version: 2 }]);
	});
	it("rolls back source creation if ticket persistence fails", async () => {
		const { db, engine } = await fixture();
		await engine.exec(
			`CREATE FUNCTION fail_write() RETURNS trigger LANGUAGE plpgsql AS $body$
 BEGIN RAISE EXCEPTION 'test failure'; END; $body$;
 CREATE TRIGGER reject_ticket BEFORE INSERT ON support_tickets FOR EACH ROW EXECUTE FUNCTION fail_write();`,
		);
		await expect(
			support.createSupportTicket(db, ticket(), alice),
		).rejects.toThrow("test failure");
		expect(
			(await engine.query("SELECT count(*)::int AS n FROM work_items")).rows[0],
		).toEqual({
			n: 0,
		});
	});
});
