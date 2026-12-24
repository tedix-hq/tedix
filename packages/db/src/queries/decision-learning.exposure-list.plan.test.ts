import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { listDecisionInstrumentation } from "./decision-instrumentation";

it("orders unexpired exposures by time and ID within tenant, actor, card and class", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`INSERT INTO organizations(id,name,slug) VALUES ('orchard','Orchard','orchard'),('other','Other','other');
 INSERT INTO decision_exposures(id,organization_id,actor_id,card_id,session_id,class_id,snapshot,context,occurred_at,expires_at)
 SELECT id,org,actor,card,'session',class_id,'{}','{}',seen,expiry FROM (VALUES
 ('b','orchard','ada','draft','review','2026-11-17','2026-12-01'),
 ('a','orchard','ada','draft','review','2026-11-17','2026-12-01'),
 ('c','orchard','ada','draft','review','2026-11-18','2026-12-01'),
 ('expired','orchard','ada','draft','review','2026-11-18','2026-11-18'),
 ('foreign','other','ada','draft','review','2026-11-18','2026-12-01'),
 ('peer','orchard','grace','draft','review','2026-11-18','2026-12-01'),
 ('card','orchard','ada','other','review','2026-11-18','2026-12-01'),
 ('class','orchard','ada','draft','edit','2026-11-18','2026-12-01')
 ) AS seed(id,org,actor,card,class_id,seen,expiry)`);
	const input = {
		organizationId: "orchard",
		actorId: "ada",
		now: "2026-11-18",
		limit: 10,
	};
	const ids = async (
		filters: Partial<typeof input> & { cardId?: string; classId?: string },
	) =>
		(
			await listDecisionInstrumentation(db, { ...input, ...filters })
		).exposures.map((row) => row.id);
	expect(await ids({})).toEqual(["c", "card", "class", "a", "b"]);
	expect(await ids({ cardId: "draft" })).toEqual(["c", "class", "a", "b"]);
	expect(await ids({ classId: "review" })).toEqual(["c", "card", "a", "b"]);
	expect(await ids({ classId: "review", cardId: "draft", limit: 2 })).toEqual([
		"c",
		"a",
	]);
	expect(await ids({ limit: 0 })).toEqual([]);
});
