import { createMigratedPostgres } from "../test/test-postgres";
import { expect, it } from "vite-plus/test";
import { organizations } from "../schema-pg/tables/access";
import {
	reserveDeckRankingBudget,
	reserveDeckRankingSlots,
} from "./deck-curator-budget";

it("atomically caps concurrent reservations, preserves tenant metadata and resets only on a new UTC day", async () => {
	const { pg, db, engine, close } = await createMigratedPostgres();
	try {
		await pg.insert(organizations).values([
			{
				id: "fictional-lighthouse",
				name: "Lighthouse",
				slug: "lighthouse",
				metadata: { industryVertical: "fictional" },
			},
			{ id: "fictional-harbor", name: "Harbor", slug: "harbor" },
		]);
		const input = {
			organizationId: "fictional-lighthouse",
			amountMicros: 5000,
			dailyLimitMicros: 10000,
		};
		const results = await Promise.all(
			Array.from({ length: 8 }, () => reserveDeckRankingBudget(db, input)),
		);
		expect(results.filter(Boolean)).toHaveLength(2);
		expect(
			await reserveDeckRankingBudget(db, {
				...input,
				organizationId: "missing",
			}),
		).toBe(false);
		expect(
			await reserveDeckRankingBudget(db, { ...input, amountMicros: -1 }),
		).toBe(false);
		const metadata = async () =>
			(
				await engine.query<{ metadata: unknown }>(
					"SELECT metadata FROM organizations WHERE id = 'fictional-lighthouse'",
				)
			).rows[0]!.metadata;
		expect(await metadata()).toMatchObject({
			industryVertical: "fictional",
			deckRankerBudget: { reservedMicros: 10000 },
		});
		expect(
			(
				await engine.query(
					"SELECT metadata FROM organizations WHERE id = 'fictional-harbor'",
				)
			).rows[0]!.metadata,
		).toBeNull();
		await engine.exec(
			"UPDATE organizations SET metadata=jsonb_set(metadata,'{deckRankerBudget,day}',to_jsonb('2000-01-01'::text)) WHERE id='fictional-lighthouse'",
		);
		expect(await reserveDeckRankingBudget(db, input)).toBe(true);
		expect(await metadata()).toMatchObject({
			deckRankerBudget: { reservedMicros: 5000 },
		});
		const slots = await Promise.all(
			Array.from({ length: 3 }, () =>
				reserveDeckRankingSlots(db, {
					...input,
					amountMicros: 1000,
					maxCards: 3,
				}),
			),
		);
		expect(slots).toEqual([3, 2, 0]);
		expect(await metadata()).toMatchObject({
			deckRankerBudget: { reservedMicros: 10000 },
		});
		await engine.exec(
			"UPDATE organizations SET metadata=jsonb_set(metadata,'{deckRankerBudget,reservedMicros}',to_jsonb('corrupt'::text)) WHERE id='fictional-lighthouse'",
		);
		expect(await reserveDeckRankingBudget(db, input)).toBe(false);
	} finally {
		await close();
	}
});
