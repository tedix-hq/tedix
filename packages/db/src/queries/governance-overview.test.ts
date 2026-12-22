import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	countPendingApprovalsByTedi,
	countReviewFlaggedSkillsByTedi,
	listGovernanceAuditEvents,
	summarizeCronExecutionsByTedi,
} from "./governance-overview";

async function fixture() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'One', 'one'), ('org-2', 'Two', 'two');" +
			"INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi-1', 'org-1', 'One', 'one'), ('tedi-2', 'org-1', 'Two', 'two'), ('tedi-9', 'org-2', 'Foreign', 'foreign');",
	);
	return fixture;
}

const ORG = "org-1";

describe("countPendingApprovalsByTedi", () => {
	it("groups pending rows per tedi within the organization", async () => {
		const { db, engine } = await fixture();
		const insert = (...params: unknown[]) =>
			engine.query(
				`INSERT INTO tedi_approval_requests (id, tedi_id, org_id, action_type, description, payload, status, created_at, expires_at)
			 VALUES ($1, $2, $3, 'deploy', 'd', '{}', 'pending', '2026-07-16T00:00:00Z', '2026-07-17T00:00:00Z')`,
				params,
			);
		await insert("a1", "tedi-1", ORG);
		await insert("a2", "tedi-1", ORG);
		await insert("a3", "tedi-2", ORG);
		await insert("a5", "tedi-1", "org-2");

		const counts = await countPendingApprovalsByTedi(db, ORG);
		expect(new Map(counts.map((row) => [row.tediId, row.count]))).toEqual(
			new Map([
				["tedi-1", 2],
				["tedi-2", 1],
			]),
		);
	});
});

describe("countReviewFlaggedSkillsByTedi", () => {
	it("counts flagged non-archived skills, with an org-scoped NULL bucket", async () => {
		const { db, engine } = await fixture();
		const insert = (...params: unknown[]) =>
			engine.query(
				`INSERT INTO skill_entries (id, organization_id, tedi_id, title, content, lifecycle_state, review_flagged_at)
			 VALUES ($1, $2, $3, 'S', 'Skill content', $4, '2026-07-16T00:00:00Z')`,
				params,
			);
		await insert("s1", ORG, "tedi-1", "crystallized");
		await insert("s2", ORG, null, "crystallized");
		await insert("s4", ORG, "tedi-1", "archived");
		await insert("s5", "org-2", "tedi-1", "crystallized");

		const counts = await countReviewFlaggedSkillsByTedi(db, ORG);
		expect(new Map(counts.map((row) => [row.tediId, row.count]))).toEqual(
			new Map<string | null, number>([
				["tedi-1", 1],
				[null, 1],
			]),
		);
	});
});

describe("summarizeCronExecutionsByTedi", () => {
	it("windows by started_at and summarizes fires/failures/last fire", async () => {
		const { db, engine } = await fixture();
		const insert = (...params: unknown[]) =>
			engine.query(
				`INSERT INTO tedi_cron_executions (id, tedi_id, org_id, cron_name, fire_key, status, started_at, created_at)
			 VALUES ($1, $2, $3, 'brain-reflection', $4, $5, $6, $7)`,
				params,
			);
		await insert(
			"c1",
			"tedi-1",
			ORG,
			"f1",
			"success",
			"2026-07-16T06:00:00Z",
			"x",
		);
		await insert(
			"c2",
			"tedi-1",
			ORG,
			"f2",
			"failure",
			"2026-07-16T08:00:00Z",
			"x",
		);
		await insert(
			"c3",
			"tedi-1",
			ORG,
			"f3",
			"running",
			"2026-07-16T09:00:00Z",
			"x",
		);
		// Outside the window.
		await insert(
			"c4",
			"tedi-1",
			ORG,
			"f0",
			"failure",
			"2026-07-14T00:00:00Z",
			"x",
		);
		// Other org.
		await insert(
			"c5",
			"tedi-9",
			"org-2",
			"f9",
			"success",
			"2026-07-16T09:00:00Z",
			"x",
		);

		const rows = await summarizeCronExecutionsByTedi(
			db,
			ORG,
			"2026-07-15T12:00:00Z",
		);
		expect(rows).toEqual([
			{
				tediId: "tedi-1",
				fires: 3,
				failures: 1,
				lastFireAt: "2026-07-16T09:00:00Z",
			},
		]);
	});
});

describe("listGovernanceAuditEvents", () => {
	it("returns only governance actions, newest first, capped", async () => {
		const { db, engine } = await fixture();
		const insert = (...params: unknown[]) =>
			engine.query(
				`INSERT INTO audit_events (id, organization_id, actor_id, actor_type, action, resource_type, timestamp)
			 VALUES ($1, $2, 'user-1', 'user', $3, 'tedi', to_timestamp($4))`,
				params,
			);
		const base = Math.floor(Date.parse("2026-07-16T00:00:00Z") / 1000);
		await insert("e0", ORG, "approval.approved", base);
		await insert("e1", ORG, "tedi.config_change", base + 100);
		await insert("e2", ORG, "approval.approved", base + 200);
		await insert("e3", ORG, "app.created", base + 300);
		await insert("e4", "org-2", "tedi.config_change", base + 400);

		const rows = await listGovernanceAuditEvents(db, ORG, 2);
		expect(rows).toMatchObject([
			{ action: "approval.approved", timestamp: new Date((base + 200) * 1000) },
			{
				action: "tedi.config_change",
				timestamp: new Date((base + 100) * 1000),
			},
		]);
	});
});
