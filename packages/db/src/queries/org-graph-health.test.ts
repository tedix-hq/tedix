import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { getOrgGraphHealth } from "./org-graph-health/report";

const NOW = "2026-08-20T12:00:00.000Z";
async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug)
			VALUES ('org', 'Example', 'example'), ('other', 'Other', 'other');
		INSERT INTO projects (id, org_id, key, name, created_at, updated_at) VALUES
			('p1', 'org', 'p1', 'Project 1', '2026-08-20', '2026-08-20'),
			('p2', 'org', 'p2', 'Project 2', '2026-08-20', '2026-08-20');
	`);
	const seed = (
		id: string,
		disposition = "accepted",
		org = "org",
		projectId: string | null = null,
		owner: string | null = null,
	) =>
		engine.query(
			"INSERT INTO work_items(id,org_id,title,disposition,project_id,accountable_owner_type,accountable_owner_id,created_at,accepted_at,admission_spec_revision) VALUES($1,$2,$3,$4,$5,'tedi',$6,$7,$8,'test')",
			[
				id,
				org,
				id,
				disposition,
				projectId,
				owner,
				NOW,
				disposition === "accepted" ? NOW : null,
			],
		);
	const edge = (from: string, to: string, org = "org") =>
		engine.query(
			"INSERT INTO work_item_relations(id,org_id,from_work_item_id,to_work_item_id,relation_type,created_at) VALUES($1,$2,$3,$4,\'blocks\',$5)",
			[`${org}:${from}:${to}`, org, from, to, NOW],
		);
	return { db, seed, edge };
}

describe("canonical organization work graph", () => {
	it("bounds cycles downstream of a root", async () => {
		const { db, seed, edge } = await fixture();
		for (const id of ["root", "a", "b"]) await seed(id);
		await edge("root", "a");
		await edge("a", "b");
		await edge("b", "a");
		expect(
			(await getOrgGraphHealth(db, { orgId: "org", now: NOW })).rootBlockers[0],
		).toMatchObject({ id: "root", downstreamBlockedCount: 2 });
	});

	it("is organization scoped", async () => {
		const { db, seed, edge } = await fixture();
		await seed("a", "accepted", "other");
		await seed("b", "accepted", "other");
		await edge("a", "b", "other");
		expect(
			(await getOrgGraphHealth(db, { orgId: "org", now: NOW })).counts
				.totalNonTerminal,
		).toBe(0);
	});

	it("is project-id scoped without a free-text project compatibility path", async () => {
		const { db, seed, edge } = await fixture();
		await seed("a", "accepted", "org", "p1");
		await seed("b", "accepted", "org", "p1");
		await seed("x", "accepted", "org", "p2");
		await seed("y", "accepted", "org", "p2");
		await edge("a", "b");
		await edge("x", "y");
		const report = await getOrgGraphHealth(db, {
			orgId: "org",
			projectId: "p1",
			now: NOW,
		});
		expect(report.rootBlockers.map((row) => row.id)).toEqual(["a"]);
	});
});
