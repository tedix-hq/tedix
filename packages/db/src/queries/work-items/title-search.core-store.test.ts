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
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";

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

		it("matches title words or the description phrase, title matches first", async () => {
			const { db } = fixture;
			const base = {
				orgId: "orchard",
				disposition: "proposed" as const,
				createdAt: "2026-11-01T00:00:00.000Z",
				admissionSpecRevision: "search-spec",
			};
			await db.insert(coreTable(db, workItems)).values([
				{ ...base, id: "search-title", title: "Page listing installed skills" },
				{
					...base,
					id: "search-description",
					title: "Fix layout",
					description: "The Skills: page clips its last row.",
					priority: "urgent",
					createdAt: "2026-11-02T00:00:00.000Z",
				},
				{
					...base,
					id: "search-scattered",
					title: "Check: lane credential renewal fails",
					description:
						"Renewal skills fail. Retry from the page that lists sessions.",
					priority: "urgent",
				},
				{
					...base,
					id: "search-other-org",
					orgId: "river",
					title: "Skills page",
				},
			]);
			const search = (offset: number) =>
				listWorkItemsPage(db, {
					orgId: "orchard",
					searchText: "skills PAGE",
					limit: 1,
					offset,
				});
			const first = await search(0);
			const second = await search(1);
			expect(first.total).toBe(2);
			expect(second.total).toBe(2);
			expect(first.data.map((row) => row.id)).toEqual(["search-title"]);
			expect(second.data.map((row) => row.id)).toEqual(["search-description"]);
			await db
				.update(coreTable(db, workItems))
				.set({ description: null })
				.where(eq(coreTable(db, workItems).id, "search-description"));
			expect((await search(0)).total).toBe(1);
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
	});
