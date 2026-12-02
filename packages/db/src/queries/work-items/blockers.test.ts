import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { deriveWorkItemReadiness } from "./readiness";
import {
	addWorkItemRelation,
	findWorkItemsBlockedBy,
	queryWorkItemBlockers,
} from "./relations";

const NOW = "2026-08-20T12:00:00.000Z";
function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const db = createDbQueryClient(createD1Facade(sqlite));
	const seed = (id: string, disposition = "accepted", orgId = "org") =>
		sqlite
			.prepare(
				"INSERT INTO work_items (id,org_id,title,disposition,created_at,accepted_at,work_class,purpose_exception_expires_at,admission_spec_revision) VALUES (?,?,?,?,?,?,'maintenance','2026-08-21T12:00:00.000Z','test-revision')",
			)
			.run(
				id,
				orgId,
				id,
				disposition,
				NOW,
				disposition === "accepted" ? NOW : null,
			);
	return { sqlite, db, seed };
}

describe("canonical Work Item dependencies", () => {
	it("reads blockers and dependents in the canonical blocks direction", async () => {
		const { db, seed } = fixture();
		seed("blocker");
		seed("dependent");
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

	it("returns no blockers when no edge exists", async () => {
		const { db, seed } = fixture();
		seed("item");
		expect(await queryWorkItemBlockers(db, "item", "org")).toEqual([]);
	});

	it("keeps accepted dependencies blocked until every blocker is terminal", async () => {
		const { sqlite, db, seed } = fixture();
		seed("a");
		seed("b");
		seed("target");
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
		sqlite
			.prepare("UPDATE work_items SET disposition='completed' WHERE id='a'")
			.run();
		expect(
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "target",
					derivedAt: NOW,
				})
			).state,
		).toBe("dependencies_blocked");
		sqlite
			.prepare("UPDATE work_items SET disposition='cancelled' WHERE id='b'")
			.run();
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
		const { db, seed } = fixture();
		seed("a", "accepted", "org");
		seed("b", "accepted", "other");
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
	});

	it("rejects self-relations", async () => {
		const { db, seed } = fixture();
		seed("a");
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
