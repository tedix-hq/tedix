import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { deriveWorkItemReadiness } from "./readiness";
import {
	addWorkItemRelation,
	findWorkItemsBlockedBy,
	queryWorkItemBlockers,
} from "./relations";

const NOW = "2026-08-20T12:00:00.000Z";
async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'),('other','Other','other')",
	);
	const seed = (id: string, disposition = "accepted", orgId = "org") =>
		engine.query(
			"INSERT INTO work_items (id,org_id,title,disposition,created_at,accepted_at,work_class,purpose_exception_expires_at,admission_spec_revision) VALUES ($1,$2,$1,$3,$4,$5,'maintenance','2026-08-21T12:00:00.000Z','test-revision')",
			[id, orgId, disposition, NOW, disposition === "accepted" ? NOW : null],
		);
	return { engine, db, seed };
}

describe("canonical Work Item dependencies", () => {
	it("reads blockers and dependents in the canonical blocks direction", async () => {
		const { db, seed } = await fixture();
		await seed("blocker");
		await seed("dependent");
		await addWorkItemRelation(db, {
			id: "r",
			orgId: "org",
			fromWorkItemId: "blocker",
			toWorkItemId: "dependent",
			relationType: "blocks",
			createdAt: NOW,
		});
		expect(
			(await queryWorkItemBlockers(db, "dependent", "org")).map((x) => x.id),
		).toEqual(["blocker"]);
		expect(
			(await findWorkItemsBlockedBy(db, "blocker", "org")).map((x) => x.id),
		).toEqual(["dependent"]);
	});

	it("excludes relation rows and joined endpoints from other organizations", async () => {
		const { db, engine, seed } = await fixture();
		await seed("blocker");
		await seed("dependent");
		await seed("foreign-blocker", "accepted", "other");
		await seed("foreign-dependent", "accepted", "other");
		// Model legacy rows whose relation organization disagrees with an endpoint.
		await engine.exec(`INSERT INTO work_item_relations
			(id, org_id, from_work_item_id, to_work_item_id, relation_type, created_at)
			VALUES
				('r1', 'org', 'foreign-blocker', 'dependent', 'blocks', '${NOW}'),
				('r2', 'org', 'blocker', 'foreign-dependent', 'blocks', '${NOW}'),
				('r3', 'other', 'blocker', 'dependent', 'blocks', '${NOW}')`);

		expect(await queryWorkItemBlockers(db, "dependent", "org")).toEqual([]);
		expect(await findWorkItemsBlockedBy(db, "blocker", "org")).toEqual([]);
	});

	it("still exposes a pending blocker when terminal blockers fill the result limit", async () => {
		const { db, engine, seed } = await fixture();
		await seed("dependent");
		await seed("pending");
		await engine.exec(`
			INSERT INTO work_items (id,org_id,title,disposition,created_at,admission_spec_revision)
			SELECT 'completed-' || n,'org','Completed','completed','${NOW}','test'
			FROM generate_series(0,199) AS n;
			INSERT INTO work_item_relations (id,org_id,from_work_item_id,to_work_item_id,relation_type,created_at)
			SELECT id,'org',id,'dependent','blocks','${NOW}' FROM work_items WHERE id <> 'dependent';
		`);

		const blockers = await queryWorkItemBlockers(db, "dependent", "org");
		expect(blockers).toHaveLength(200);
		expect(blockers[0]?.id).toBe("pending");
	});

	it("returns no blockers when no edge exists", async () => {
		const { db, seed } = await fixture();
		await seed("item");
		expect(await queryWorkItemBlockers(db, "item", "org")).toEqual([]);
	});

	it("keeps accepted dependencies blocked until every blocker is terminal", async () => {
		const { engine, db, seed } = await fixture();
		await seed("a");
		await seed("b");
		await seed("target");
		for (const id of ["a", "b"])
			await addWorkItemRelation(db, {
				id: `r-${id}`,
				orgId: "org",
				fromWorkItemId: id,
				toWorkItemId: "target",
				relationType: "blocks",
				createdAt: NOW,
			});
		expect(
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "target",
					budgetAdmissible: true,
					resourcesAvailable: true,
					derivedAt: NOW,
				})
			).state,
		).toBe("dependencies_blocked");
		await engine.exec(
			"UPDATE work_items SET disposition='completed' WHERE id='a'",
		);
		expect(
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "target",
					derivedAt: NOW,
				})
			).state,
		).toBe("dependencies_blocked");
		await engine.exec(
			"UPDATE work_items SET disposition='cancelled' WHERE id='b'",
		);
		expect(
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "target",
					budgetAdmissible: true,
					resourcesAvailable: true,
					derivedAt: NOW,
				})
			).state,
		).toBe("ready");
	});

	it("rejects cross-organization relation endpoints", async () => {
		const { db, engine, seed } = await fixture();
		await seed("a", "accepted", "org");
		await seed("b", "accepted", "other");
		await expect(
			addWorkItemRelation(db, {
				id: "r",
				orgId: "org",
				fromWorkItemId: "a",
				toWorkItemId: "b",
				relationType: "blocks",
				createdAt: NOW,
			}),
		).rejects.toThrow("Both relation endpoints");
		expect(
			(await engine.query("SELECT id FROM work_item_relations")).rows,
		).toEqual([]);
	});

	it("rejects self-relations", async () => {
		const { db, seed } = await fixture();
		await seed("a");
		await expect(
			addWorkItemRelation(db, {
				id: "r",
				orgId: "org",
				fromWorkItemId: "a",
				toWorkItemId: "a",
				relationType: "blocks",
				createdAt: NOW,
			}),
		).rejects.toThrow("cannot relate to itself");
	});
});
