import type { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { organizations } from "../../schema/organizations";
import { projects } from "../../schema/projects";
import { workItemRelations, workItems } from "../../schema/work-items";
import {
	createMigratedStore,
	type MigratedStoreFixture,
} from "../../test/migrated-stores";
import { listOpenWorkItemsAcrossProjects, listWorkItemsPage } from "./crud";

const TITLES = [
	"Harvest 100% of apples",
	"Harvest 100 apples",
	"50%_off pruning",
	"50 off pruning",
	"a_b split",
	"ab split",
	"path x\\y backslash",
	"path xy backslash",
	"it's quoted",
	"Café opening",
	"CAFÉ OPENING",
	"naïve plan",
	"VERIFICATION of trees",
	"verify me",
	"Vérification",
	"Er",
	"ordinary task",
	"Ordinary Task two",
	"   ",
];
const NEEDLES = [
	"%",
	"_",
	"\\",
	"100%",
	"50%_",
	"a_b",
	"x\\y",
	"'",
	"café",
	"CAFÉ",
	"é",
	"verif",
	"VERIFICATION",
	"er",
	"e",
	" ",
	"ordinary task",
	"zzz-not-present",
];

const asciiLower = (text: string) =>
	text.replace(/[A-Z]/g, (char) => char.toLowerCase());

interface Seed {
	id: string;
	orgId: string;
	projectId: string | null;
	title: string;
	disposition: "proposed" | "accepted" | "completed";
	priority: "urgent" | "high" | "normal" | "low";
	createdAt: string;
}

const SEEDS: Seed[] = TITLES.flatMap((title, i) => {
	const createdAt = new Date(Date.UTC(2026, 10, 1, 0, i % 7)).toISOString();
	const base = {
		title,
		priority: (["urgent", "high", "normal", "low"] as const)[i % 4]!,
		createdAt,
	};
	return [
		{
			...base,
			id: `orchard-${String(i).padStart(2, "0")}`,
			orgId: "orchard",
			projectId: i % 3 === 0 ? null : i % 3 === 1 ? "trees" : "vines",
			disposition: (["proposed", "accepted", "completed"] as const)[i % 3]!,
		},
		{
			...base,
			id: `river-${String(i).padStart(2, "0")}`,
			orgId: "river",
			projectId: null,
			disposition: "accepted" as const,
		},
	];
});

const matches = (seed: Seed, needle: string) =>
	asciiLower(seed.title).includes(needle.toLowerCase());

for (const store of ["d1", "postgres"] as const)
	describe(`Work title search on ${store}`, () => {
		let fixture: MigratedStoreFixture;
		beforeAll(async () => {
			fixture = await createMigratedStore(store);
			const { db } = fixture;
			await db.insert(coreTable(db, organizations)).values([
				{ id: "orchard", name: "Orchard", slug: "orchard" },
				{ id: "river", name: "River", slug: "river" },
			]);
			await db.insert(coreTable(db, projects)).values(
				["trees", "vines"].map((id) => ({
					id,
					orgId: "orchard",
					key: id.toUpperCase(),
					name: id,
					createdAt: "2026-11-01T00:00:00.000Z",
				})),
			);
			for (const seed of SEEDS)
				await db
					.insert(coreTable(db, workItems))
					.values({ ...seed, admissionSpecRevision: `spec-${seed.id}` });
		}, 60_000);
		afterAll(() => fixture?.close());

		it("matches literal substrings with exact ids and totals inside the organization", async () => {
			for (const needle of NEEDLES) {
				const expected = SEEDS.filter(
					(seed) => seed.orgId === "orchard" && matches(seed, needle),
				)
					.map((seed) => seed.id)
					.sort();
				const page = await listWorkItemsPage(fixture.db, {
					orgId: "orchard",
					titleContains: needle,
					limit: 100,
				});
				expect(
					{ needle, ids: page.data.map((row) => row.id).sort() },
					needle,
				).toEqual({ needle, ids: expected });
				expect(page.total, needle).toBe(expected.length);
			}
		});

		it("keeps exact totals across pages, other filters and both board orderings", async () => {
			const cases = [
				{ titleContains: "e", limit: 3, offset: 2 },
				{ titleContains: "e", limit: 3, offset: 500 },
				{ titleContains: "e", disposition: "accepted" as const },
				{ titleContains: "harvest", projectId: "trees" },
				{ titleContains: "harvest", projectId: null },
				{ titleContains: "_", dispatchReadyOnly: true },
				{ titleContains: "o", dispatchReadyOnly: true, limit: 4, offset: 1 },
			];
			for (const { titleContains, ...rest } of cases) {
				const label = JSON.stringify({ titleContains, ...rest });
				const unfiltered = await listWorkItemsPage(fixture.db, {
					orgId: "orchard",
					...rest,
					limit: 100,
					offset: 0,
				});
				const expected = unfiltered.data
					.filter((row) => asciiLower(row.title).includes(titleContains))
					.map((row) => row.id);
				const page = await listWorkItemsPage(fixture.db, {
					orgId: "orchard",
					titleContains,
					...rest,
				});
				expect(page.total, label).toBe(expected.length);
				const offset = rest.offset ?? 0;
				expect(
					page.data.map((row) => row.id),
					label,
				).toEqual(expected.slice(offset, offset + (rest.limit ?? 50)));
			}
		});

		it("counts open matches per project for the cross-project caller", async () => {
			for (const needle of ["harvest", "%", "e", "zzz-not-present"]) {
				const result = await listOpenWorkItemsAcrossProjects(fixture.db, {
					orgId: "orchard",
					projectIds: ["trees", "vines"],
					titleContains: needle,
					limit: 100,
				});
				const open = SEEDS.filter(
					(seed) =>
						seed.orgId === "orchard" &&
						(seed.projectId === "trees" || seed.projectId === "vines") &&
						seed.disposition !== "completed" &&
						matches(seed, needle),
				);
				const expectedCounts: Record<string, number> = {};
				for (const seed of open)
					expectedCounts[seed.projectId!] =
						(expectedCounts[seed.projectId!] ?? 0) + 1;
				expect(
					Object.fromEntries(
						result.counts.map((row) => [row.projectId, row.open]),
					),
					needle,
				).toEqual(expectedCounts);
				expect(result.items.map((row) => row.id).sort(), needle).toEqual(
					open.map((seed) => seed.id).sort(),
				);
			}
		});

		it("excludes dependency-blocked Work before dispatch paging and restores it when the blocker closes", async () => {
			const { db } = fixture;
			const items = coreTable(db, workItems);
			const relations = coreTable(db, workItemRelations);
			const base = {
				orgId: "orchard",
				disposition: "accepted" as const,
				createdAt: "2026-11-01T00:00:00.000Z",
				admissionSpecRevision: "dispatch-spec",
			};
			const dispatch = {
				executorId: "codex",
				executorType: "external_agent" as const,
				dispatchState: "ready" as const,
			};
			await db.insert(items).values([
				{ ...base, id: "blocker", title: "Blocker" },
				{
					...base,
					...dispatch,
					id: "dependent",
					title: "Dependent",
					priority: "urgent",
				},
				{ ...base, ...dispatch, id: "independent", title: "Independent" },
			]);
			await db.insert(relations).values({
				id: "dependency",
				orgId: base.orgId,
				fromWorkItemId: "blocker",
				toWorkItemId: "dependent",
				relationType: "blocks",
				createdAt: base.createdAt,
			});
			const list = (dispatchReadyOnly: boolean) =>
				listWorkItemsPage(db, {
					orgId: base.orgId,
					executor: "codex",
					dispatchReadyOnly,
					limit: 1,
				});
			expect(await list(true)).toMatchObject({
				data: [{ id: "independent" }],
				total: 1,
			});
			expect(await list(false)).toMatchObject({
				data: [{ id: "dependent" }],
				total: 2,
			});
			await db
				.update(items)
				.set({ disposition: "cancelled" })
				.where(eq(items.id, "blocker"));
			expect(await list(true)).toMatchObject({
				data: [{ id: "dependent" }],
				total: 2,
			});
		});

		if (store === "postgres")
			it("binds the whole pattern so the title trigram index can serve it", async () => {
				const engine = fixture.engine as PGlite;
				const seen: Array<{ sql: string; params: unknown[] }> = [];
				const query = engine.query.bind(engine);
				engine.query = ((sql: string, params?: unknown[], options?: never) => {
					seen.push({ sql, params: params ?? [] });
					return query(sql, params, options);
				}) as PGlite["query"];
				try {
					await listWorkItemsPage(fixture.db, {
						orgId: "orchard",
						titleContains: "50%_",
					});
				} finally {
					engine.query = query;
				}
				const clause = seen
					.map((entry) => ({
						match:
							/translate\("work_items"\."title", [^)]*\) LIKE \$(\d+) ESCAPE '\\'/.exec(
								entry.sql,
							),
						params: entry.params,
					}))
					.find((entry) => entry.match);
				expect(clause, "generated title clause").toBeDefined();
				const pattern = clause!.params[Number(clause!.match![1]) - 1];
				expect(pattern).toBe("%50\\%\\_%");
				await engine.exec("SET enable_seqscan = off");
				try {
					const plan = await engine.query<{ "QUERY PLAN": string }>(
						`EXPLAIN SELECT id FROM work_items WHERE ${clause!.match![0].replace(/\$\d+/, "$1")}`,
						[pattern],
					);
					expect(
						plan.rows.map((row) => row["QUERY PLAN"]).join("\n"),
					).toContain("idx_work_items_title_trgm");
				} finally {
					await engine.exec("RESET enable_seqscan");
				}
			});
	});
