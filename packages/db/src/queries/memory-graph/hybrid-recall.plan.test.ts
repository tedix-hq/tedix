import { expect, it, vi } from "vite-plus/test";
import {
	memoryDomains,
	memoryFacts,
	tediExpertise,
} from "../../schema-pg/tables/memory";
import { tedis } from "../../schema-pg/tables/tedis";
import { createMigratedPostgres } from "../../test/test-postgres";
import { sweepExpiredProbationFacts } from "../fact-lifecycle";
import { getExpertise } from "./expertise";

import { decayConfidence } from "./fact-lifecycle";
import { recordRecallAccess } from "./hybrid-recall";

it.each([10, 100])(
	"throttles %i recall results and preserves projection and lifecycle inputs",
	async (size) => {
		const { db, engine, close } = await createMigratedPostgres();
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-11-21T12:00:00.000Z"));
		try {
			await engine.exec(
				`INSERT INTO organizations(id,name,slug) VALUES ('orchard','Orchard','orchard'), ('other','Other','other')`,
			);
			const scope = { organizationId: "orchard" };
			await db.insert(tedis).values({
				runtimeProfileId: "fixture-runtime",
				id: "tedi",
				organizationId: "orchard",
				name: "Shipping",
				slug: "shipping",
			});
			await db
				.insert(memoryDomains)
				.values({ id: "domain", organizationId: "orchard", name: "Shipping" });
			await db.insert(tediExpertise).values({
				id: "expertise",
				tediId: "tedi",
				domainId: "domain",
				factCount: size,
				avgConfidence: 0.8,
			});
			const ids = Array.from({ length: size }, (_, i) => `fact-${i}`);
			for (const id of [...ids, "overflow", "foreign"]) {
				await db.insert(memoryFacts).values({
					id,
					organizationId: id === "foreign" ? "other" : "orchard",
					tediId: id === "foreign" ? null : "tedi",
					domainId: id === "foreign" ? null : "domain",
					content: "Shipping advice",
					factType: "technical",
					confidence: 0.8,
					usageCount: 1,
					status: "probation",
					createdAt: "2020-01-01T00:00:00.000Z",
					updatedAt: "2020-01-01T00:00:00.000Z",
				});
			}
			const changes = async () =>
				Number(
					(
						await engine.query<{ n: number }>(
							"SELECT sum(access_count)::int AS n FROM memory_facts",
						)
					).rows[0]!.n,
				);
			const measure = async (run: () => unknown) => {
				const before = await changes();
				await run();
				return (await changes()) - before;
			};
			await engine.exec("DELETE FROM graph_projection_outbox");
			const searchIds = [
				...ids,
				...ids,
				"foreign",
				...(size === 100 ? ["overflow"] : []),
			];
			const first = await measure(() =>
				recordRecallAccess(db, scope, searchIds),
			);
			expect(first).toBe(size);
			const burst = await measure(() =>
				Promise.all(
					Array.from({ length: 5 }, () =>
						recordRecallAccess(db, scope, searchIds),
					),
				),
			);
			expect(burst).toBe(0);
			vi.setSystemTime(new Date("2026-11-21T12:04:59.999Z"));
			expect(
				await measure(() => recordRecallAccess(db, scope, searchIds)),
			).toBe(0);
			vi.setSystemTime(new Date("2026-11-21T12:05:00.000Z"));
			const nextWindow = await measure(() =>
				recordRecallAccess(db, scope, searchIds),
			);
			expect(nextWindow).toBe(first);
			const count = async (query: string) =>
				Number((await engine.query<{ n: number }>(query)).rows[0]!.n);
			expect(
				await count(
					"SELECT count(*) AS n FROM memory_facts WHERE access_count=2 AND last_accessed_at='2026-11-21T12:05:00.000Z'",
				),
			).toBe(size);
			expect(
				await count(
					"SELECT access_count AS n FROM memory_facts WHERE id='foreign'",
				),
			).toBe(0);
			expect(
				await count(
					"SELECT count(*) AS n FROM graph_projection_outbox WHERE entity_kind='fact' AND operation='upsert'",
				),
			).toBe(2 * size);
			const [expertise] = await getExpertise(db, scope, "tedi");
			// The untouched overflow fact keeps the baseline score.
			expect(expertise!.competenceScore).toBeCloseTo(
				(size * 0.4 + 0.8) / (size + 1),
			);
			expect(
				await decayConfidence(db, scope, 0.99, 0.1, { factIds: ids }),
			).toBe(0);
			const archived = await sweepExpiredProbationFacts(db, {
				organizationId: "orchard",
			});
			expect(archived.archivedIds.some((id) => ids.includes(id))).toBe(false);
			expect(archived.archivedIds).toContain("overflow");
		} finally {
			vi.useRealTimers();
			await close();
		}
	},
);
