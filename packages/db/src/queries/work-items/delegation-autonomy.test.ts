import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { createMigratedPostgres } from "../../test/test-postgres";
import { listWorkActivity } from "./activity";
import { WorkFactoryProjectionCursorSchema } from "@tedix/api-contract/schemas/work-factory-projections";
import { workEvents } from "../../schema/work-events";
import {
	readDelegationAutonomyLessons,
	readDelegationFyi,
	recordDelegationAutonomyFeedback,
	recordDelegationFyi,
} from "./delegation-autonomy";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES ('org','Example','example');
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES ('project','org','EXAMPLE','Example','2026-10-19T00:00:00.000Z');
		INSERT INTO work_items(id,org_id,title,disposition,project_id,work_kind,created_at,admission_spec_revision)
		VALUES ('research','org','Research','accepted','project','coding','2026-10-19T00:00:00.000Z','test');
	`);
	return { engine, db };
}
const input = {
	orgId: "org",
	workItemId: "research",
	at: "2026-10-19T12:00:00.000Z",
	fyi: {
		classId: "delegation:multi_hop_read",
		homeRunId: "home",
		childRunId: "child",
		tediId: "tedi",
		tediName: "Researcher",
		task: "Review the paper",
		outcome: "queued",
	},
};
describe("delegation FYI and correction lessons", () => {
	it("keeps lesson read failures closed", async () => {
		const { db } = await fixture();
		const failure = new Error("Work events unavailable");
		const read = vi.spyOn(db, "selectDistinct").mockImplementation(() => {
			throw failure;
		});
		try {
			await expect(readDelegationAutonomyLessons(db, input.orgId)).rejects.toBe(
				failure,
			);
		} finally {
			read.mockRestore();
		}
	});

	it("records one receipt per outcome on retries and projects task, tedi, and outcome into Feed", async () => {
		const { db, engine } = await fixture();
		await Promise.all([
			recordDelegationFyi(db, input),
			recordDelegationFyi(db, input),
		]);
		await recordDelegationFyi(db, {
			...input,
			fyi: { ...input.fyi, outcome: "completed" },
		});
		expect(
			(await engine.query("SELECT count(*)::int AS n FROM work_events")).rows,
		).toEqual([{ n: 2 }]);
		const feed = await listWorkActivity(db, { orgId: "org" });
		expect(feed.events.map((row) => row.delegationFyi?.outcome).sort()).toEqual(
			["completed", "queued"],
		);
		const firstEvent = feed.events.at(0)!;
		expect(firstEvent.body).toContain("Researcher");
		expect(firstEvent.delegationFyi?.task).toBe("Review the paper");
		const page = await listWorkActivity(db, { orgId: "org", limit: 1 });
		expect(
			WorkFactoryProjectionCursorSchema.safeParse(page.nextCursor).success,
		).toBe(true);
		expect(
			(
				await listWorkActivity(db, {
					orgId: "org",
					cursor: page.nextCursor!,
					limit: 1,
				})
			).events,
		).toHaveLength(1);
		expect((await listWorkActivity(db, { orgId: "other" })).events).toEqual([]);
	});
	it("idempotently tightens the exact class from owner feedback and fences cross-tenant or fabricated receipts", async () => {
		const { db, engine } = await fixture();
		await recordDelegationFyi(db, input);
		const event = (await listWorkActivity(db, { orgId: "org" })).events.at(0)!;
		const feedback = {
			orgId: "org",
			workItemId: "research",
			eventId: event.id,
			userId: "owner",
			at: input.at,
		};
		await recordDelegationAutonomyFeedback(db, feedback);
		await recordDelegationAutonomyFeedback(db, feedback);
		expect(await readDelegationAutonomyLessons(db, "org")).toEqual([
			"delegation:multi_hop_read",
		]);
		expect(await readDelegationAutonomyLessons(db, "other")).toEqual([]);
		expect(
			(
				await engine.query(
					"SELECT count(*)::int AS n FROM work_events WHERE event_type='delegation.autonomy.corrected'",
				)
			).rows,
		).toEqual([{ n: 1 }]);
		await expect(
			recordDelegationAutonomyFeedback(db, { ...feedback, orgId: "other" }),
		).rejects.toMatchObject({ name: "WorkControlError", code: "NOT_FOUND" });
		await expect(
			recordDelegationAutonomyFeedback(db, { ...feedback, eventId: "unknown" }),
		).rejects.toMatchObject({ name: "WorkControlError", code: "NOT_FOUND" });
	});
	it("does not project or learn from forged FYI metadata on comments or other actors' events", async () => {
		const { db } = await fixture();
		for (const [eventType, actorType, actorId] of [
			["comment", "system", "home"],
			["delegation.fyi", "external_agent", "harness"],
			["delegation.fyi", "system", "other"],
		] as const) {
			const id = crypto.randomUUID();
			await db.insert(coreTable(db, workEvents)).values({
				id,
				orgId: "org",
				workItemId: "research",
				eventType,
				actorType,
				actorId,
				payload: { summary: "Untrusted metadata", delegationFyi: input.fyi },
				occurredAt: input.at,
			});
			expect(
				await readDelegationFyi(db, {
					orgId: "org",
					workItemId: "research",
					eventId: id,
				}),
			).toBeNull();
			await expect(
				recordDelegationAutonomyFeedback(db, {
					orgId: "org",
					workItemId: "research",
					eventId: id,
					userId: "owner",
					at: input.at,
				}),
			).rejects.toThrow("not found");
		}
		expect(
			(await listWorkActivity(db, { orgId: "org" })).events.every(
				(event) => !event.delegationFyi,
			),
		).toBe(true);
		expect(await readDelegationAutonomyLessons(db, "org")).toEqual([]);
	});
});

it("retains exact policy provenance in the FYI receipt", async () => {
	const { db } = await fixture();
	const policyPack = { id: "org-policy", version: 7 };
	await recordDelegationFyi(db, {
		...input,
		fyi: { ...input.fyi, policyPack },
	});
	const receipt = await readDelegationFyi(db, {
		orgId: input.orgId,
		workItemId: input.workItemId,
		childRunId: input.fyi.childRunId,
	});
	expect(receipt?.payload.delegationFyi).toMatchObject({ policyPack });
});
