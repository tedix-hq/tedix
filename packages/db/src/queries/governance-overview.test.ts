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
	it("groups pending rows per tedi, ignoring resolved rows and other orgs", async () => {
		const { db, engine } = await fixture();
		const insert = (...params: unknown[]) =>
			engine.query(
				`INSERT INTO tedi_approval_requests (id, tedi_id, org_id, action_type, description, payload, status, created_at, expires_at)
			 VALUES ($1, $2, $3, 'deploy', 'd', '{}', $4, '2026-07-16T00:00:00Z', '2026-07-17T00:00:00Z')`,
				params,
			);
		await insert("a1", "tedi-1", ORG, "pending");
		await insert("a2", "tedi-1", ORG, "pending");
		await insert("a3", "tedi-2", ORG, "pending");
		await insert("a4", "tedi-1", ORG, "approved");
		await insert("a5", "tedi-1", "org-2", "pending");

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
			 VALUES ($1, $2, $3, 'S', 'Skill content', $4, $5)`,
				params,
			);
		await insert("s1", ORG, "tedi-1", "crystallized", "2026-07-16T00:00:00Z");
		await insert("s2", ORG, null, "crystallized", "2026-07-16T00:00:00Z");
		// Not flagged.
		await insert("s3", ORG, "tedi-1", "active", null);
		// Flagged but archived — out of scope.
		await insert("s4", ORG, "tedi-1", "archived", "2026-07-16T00:00:00Z");
		// Other org.
		await insert(
			"s5",
			"org-2",
			"tedi-1",
			"crystallized",
			"2026-07-16T00:00:00Z",
		);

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
				`INSERT INTO audit_events (id, organization_id, actor_id, actor_type, action, resource_type, resource_id, timestamp)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, to_timestamp($8))`,
				params,
			);
		const base = Math.floor(Date.parse("2026-07-16T00:00:00Z") / 1000);
		await insert(
			"e1",
			ORG,
			"user-1",
			"user",
			"tedi.config_change",
			"tedi",
			"t1",
			base + 100,
		);
		await insert(
			"e2",
			ORG,
			"system",
			"service",
			"approval.approved",
			"approval",
			"a1",
			base + 200,
		);
		// Non-governance action — excluded.
		await insert(
			"e3",
			ORG,
			"user-1",
			"user",
			"app.created",
			"app",
			"app1",
			base + 300,
		);
		// Other org — excluded.
		await insert(
			"e4",
			"org-2",
			"user-1",
			"user",
			"tedi.config_change",
			"tedi",
			"t2",
			base + 400,
		);

		const rows = await listGovernanceAuditEvents(db, ORG, 10);
		expect(rows.map((row) => row.action)).toEqual([
			"approval.approved",
			"tedi.config_change",
		]);
		expect(rows[0]?.timestamp).toBeInstanceOf(Date);

		const capped = await listGovernanceAuditEvents(db, ORG, 1);
		expect(capped).toHaveLength(1);
	});
});
