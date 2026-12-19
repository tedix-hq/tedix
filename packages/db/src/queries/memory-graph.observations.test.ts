import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { memoryFacts } from "../schema/memory-facts";
import { memoryEdges } from "../schema/memory-edges";
import {
	memoryEntities,
	memoryEntityMentions,
	memoryEntityResolutions,
} from "../schema/memory-entities";
import { createD1Facade, type SyncSqliteDatabase } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import {
	consolidateMemory,
	refreshConsolidatedForFact,
} from "./memory-graph/consolidation";
import {
	filterConsolidatedEvidence,
	preferConsolidatedFacts,
} from "./memory-graph/consolidation-evidence";
import { readConsolidation } from "./memory-graph/consolidation-format";
import { listMemoryObservations } from "./memory-graph/observations";
import { invalidateFact } from "./memory-graph/fact-lifecycle";
import { createEdge } from "./memory-graph/edges";
import { updateFact } from "./memory-graph/facts";
import { filterEvidenceBackedLessons } from "./memory-graph/agent-lesson-evidence";

const ORG = "fictional-orchard";
const TOPIC = "orchard:repository";
const scope = { organizationId: ORG };

function setup(onPrepare?: (query: string, db: SyncSqliteDatabase) => void) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(
		schemaDdl(
			memoryFacts,
			memoryEdges,
			memoryEntities,
			memoryEntityMentions,
			memoryEntityResolutions,
		),
	);
	sqlite.exec(
		readFileSync(
			new URL(
				"../../drizzle/20261022001402_memory-fact-citations/migration.sql",
				import.meta.url,
			),
			"utf8",
		),
	);
	const db = createDbClient(createD1Facade(sqlite, { onPrepare }));
	const fact = async (
		id: string,
		content: string,
		orgId = ORG,
		options: {
			tediId?: string;
			visibility?: "org" | "private";
			topic?: string;
			confidence?: number;
			observationTopic?: string;
		} = {},
	) => {
		await db.insert(memoryFacts).values({
			id,
			organizationId: orgId,
			content,
			topicKey: options.topic ?? TOPIC,
			metadata: options.observationTopic
				? { observationTopic: options.observationTopic }
				: undefined,
			factType: "technical",
			status: "active",
			reviewStatus: "confirmed",
			visibility: options.visibility ?? "org",
			memoryScope: options.tediId ? "tedi" : "org",
			tediId: options.tediId,
			confidence: options.confidence ?? 0.8,
			validFrom: id === "a" ? "2026-09-01T00:00:00Z" : "2026-09-02T00:00:00Z",
		});
	};
	const heads = () => listMemoryObservations(db, scope);
	const history = () =>
		listMemoryObservations(db, scope, { includeHistory: true });
	const observation = async () =>
		(await heads()).find(
			(row) => readConsolidation(row)?.kind === "observation",
		)!;
	const summary = async () =>
		(await heads()).find(
			(row) => readConsolidation(row)?.kind === "standing_summary",
		)!;
	return { sqlite, db, fact, heads, history, observation, summary };
}

describe("evidence-backed observations and standing summaries", () => {
	it("consolidates one scoped topic, keeps canonical quotes, and reruns without new versions", async () => {
		const { db, fact, history, observation, summary } = setup();
		await fact("a", "The Orchard repo uses batch writes.", ORG, {
			confidence: 0.9,
		});
		await fact("b", "The Orchard repo tests writes with a D1 facade.", ORG, {
			confidence: 0.7,
		});
		await consolidateMemory(db, { organizationId: ORG });
		const row = await observation();
		expect(row.content).toBe(
			"The Orchard repo uses batch writes. The Orchard repo tests writes with a D1 facade.",
		);
		expect(row.confidence).toBeCloseTo(0.8);
		expect(readConsolidation(row)).toMatchObject({
			revision: 1,
			state: "live",
			firstSeen: "2026-09-01T00:00:00Z",
			lastSeen: "2026-09-02T00:00:00Z",
			evidence: {
				version: 1,
				supportCount: 2,
				sources: [
					{
						kind: "fact",
						id: "a",
						quote: "The Orchard repo uses batch writes.",
					},
					{
						kind: "fact",
						id: "b",
						quote: "The Orchard repo tests writes with a D1 facade.",
					},
				],
			},
		});
		expect(readConsolidation(await summary())?.observationIds).toEqual([
			row.id,
		]);
		await consolidateMemory(db, { organizationId: ORG });
		expect(await history()).toHaveLength(2);
	});
	it("refines new evidence and retains prior text and a trace", async () => {
		const { db, fact, history, observation } = setup();
		await fact("a", "Orchard uses batch writes.");
		await fact("b", "Orchard tests batch writes.");
		await consolidateMemory(db, { organizationId: ORG });
		const before = await observation();
		await fact("c", "Orchard chunks writes below 100 parameters.");
		await consolidateMemory(db, { organizationId: ORG });
		const after = await observation();
		expect(after.id).toBe(before.id);
		expect(readConsolidation(after)).toMatchObject({
			revision: 2,
			evidence: { supportCount: 3 },
			refresh: { reason: "source_changed", previousText: before.content },
		});
		expect(
			(await history()).find(
				(row) => row.id === readConsolidation(after)?.previousVersionId,
			)?.content,
		).toBe(before.content);
	});
	it("retracts the exact lost claim from both levels immediately, then drops all claims", async () => {
		const { db, fact, observation, summary } = setup();
		await fact("a", "Orchard uses batches.");
		await fact("b", "Orchard runs D1 tests.");
		await consolidateMemory(db, { organizationId: ORG });
		await invalidateFact(
			db,
			{ organizationId: ORG },
			"a",
			"Fictional fixture correction",
		);
		expect((await observation()).content).toBe("Orchard runs D1 tests.");
		expect((await summary()).content).toBe("Orchard runs D1 tests.");
		expect(readConsolidation(await observation())).toMatchObject({
			revision: 2,
			evidence: { supportCount: 1 },
			refresh: {
				reason: "source_invalidated",
				removedSourceFactIds: ["a"],
				sourceFactIds: expect.arrayContaining(["a"]),
			},
		});
		await invalidateFact(db, { organizationId: ORG }, "b");
		for (const row of [await observation(), await summary()])
			expect(readConsolidation(row)).toMatchObject({
				state: "retracted",
				evidence: { supportCount: 0, state: "held" },
			});
		expect(
			await filterConsolidatedEvidence(db, { organizationId: ORG }, [
				await observation(),
				await summary(),
			]),
		).toEqual([]);
	});
	it("re-evaluates a supersede edge even if validTo was not set", async () => {
		const { db, fact, observation, summary } = setup();
		await fact("a", "Orchard uses old storage.");
		await fact("b", "Orchard has nightly checks.");
		await consolidateMemory(db, { organizationId: ORG });
		await fact("c", "Orchard uses new storage.");
		await createEdge(
			db,
			{ organizationId: ORG },
			{
				id: "replace",
				sourceFactId: "c",
				targetFactId: "a",
				relationType: "supersedes",
			},
		);
		expect((await observation()).content).not.toContain("old storage");
		expect((await summary()).content).toContain("new storage");
		expect(
			readConsolidation(await observation())?.refresh.removedSourceFactIds,
		).toEqual(["a"]);
	});
	it("fails closed between a direct source change and background refresh, preserving raw-fact fallback", async () => {
		const { sqlite, db, fact, observation, summary } = setup();
		await fact("a", "Orchard uses batches.");
		await fact("b", "Orchard runs D1 tests.");
		await consolidateMemory(db, { organizationId: ORG });
		sqlite.exec(
			"UPDATE memory_facts SET valid_to = CURRENT_TIMESTAMP WHERE id = 'a'",
		);
		const source = await db.select().from(memoryFacts);
		const raw = source.find((row) => row.id === "b")!;
		expect(
			await filterEvidenceBackedLessons(db, { organizationId: ORG }, [
				raw,
				await observation(),
				await summary(),
			]),
		).toEqual([raw]);
		await consolidateMemory(db, { organizationId: ORG });
		expect(readConsolidation(await summary())?.evidence.supportCount).toBe(1);
	});
	it("prefers a live summary over its observations and raw facts at the shared recall boundary", async () => {
		const { db, fact, observation, summary } = setup();
		await fact("a", "Orchard uses batches.");
		await fact("b", "Orchard runs D1 tests.");
		await consolidateMemory(db, { organizationId: ORG });
		const all = await db.select().from(memoryFacts);
		const standingSummary = await summary();
		expect(await filterEvidenceBackedLessons(db, scope, all)).toEqual([
			standingSummary,
		]);
		const withoutSummary = all.filter((row) => row.id !== standingSummary.id);
		expect(
			await filterEvidenceBackedLessons(db, scope, withoutSummary),
		).toEqual([await observation()]);
	});
	it("keeps organization and private tedi observations separate when writing and listing", async () => {
		const { db, fact, heads } = setup();
		const pine = { organizationId: "fictional-pine" };
		await fact("a", "Orchard uses batches.");
		await fact("pine-a", "Pine uses queues.", pine.organizationId);
		for (const tediId of ["own-worker", "other-worker"])
			await fact(`${tediId}-a`, `${tediId} drafts.`, ORG, {
				tediId,
				visibility: "private",
			});
		await consolidateMemory(db, scope);
		expect(await heads()).toEqual([]);

		await fact("b", "Orchard tests batches.");
		await fact("pine-b", "Pine tests queues.", pine.organizationId);
		for (const tediId of ["own-worker", "other-worker"])
			await fact(`${tediId}-b`, `${tediId} reviews.`, ORG, {
				tediId,
				visibility: "private",
			});
		await consolidateMemory(db, scope);
		await consolidateMemory(db, pine);
		const orchardText = "Orchard uses batches. Orchard tests batches.";
		const pineText = "Pine uses queues. Pine tests queues.";
		const ownText = "own-worker drafts. own-worker reviews.";
		expect((await heads()).map((row) => row.content)).toEqual([
			orchardText,
			orchardText,
		]);
		expect(
			(await listMemoryObservations(db, pine)).map((row) => row.content),
		).toEqual([pineText, pineText]);
		const ownRows = await listMemoryObservations(db, scope, {
			tediId: "own-worker",
		});
		expect(ownRows.map((row) => row.content).sort()).toEqual([
			orchardText,
			orchardText,
			ownText,
			ownText,
		]);
		expect(
			await listMemoryObservations(db, scope, { tediId: "other-worker" }),
		).toHaveLength(4);
	});
	it("refreshes edited source text without retaining its previous unsupported claim", async () => {
		const { db, fact, observation, summary } = setup();
		await fact("a", "Orchard uses old batches.");
		await fact("b", "Orchard runs tests.");
		await consolidateMemory(db, { organizationId: ORG });
		await updateFact(db, { organizationId: ORG }, "a", {
			content: "Orchard uses revised batches.",
		});
		expect((await observation()).content).toContain("revised batches");
		expect((await summary()).content).not.toContain("old batches");
	});
	it("does not claim completeness for oversized clusters and stays under D1 parameter limits", async () => {
		const { db, fact, heads } = setup();
		for (let i = 0; i < 51; i++)
			await fact(`fact-${i}`, `Orchard evidence ${i}.`);
		expect(
			(await consolidateMemory(db, { organizationId: ORG })).overflow,
		).toBe(1);
		expect(await heads()).toEqual([]);
	});
	it("holds cached claims after an edit beyond the quote or a privacy change", async () => {
		const { sqlite, db, fact, observation, summary } = setup();
		await fact("a", "Orchard " + "evidence ".repeat(45) + "old ending.");
		await fact("b", "Orchard runs tests.");
		await consolidateMemory(db, { organizationId: ORG });
		sqlite.exec(
			"UPDATE memory_facts SET content = replace(content, 'old ending.', 'new ending.') WHERE id = 'a'",
		);
		expect(
			await filterConsolidatedEvidence(db, { organizationId: ORG }, [
				await observation(),
				await summary(),
			]),
		).toEqual([]);
		await consolidateMemory(db, { organizationId: ORG });
		sqlite.exec(
			"UPDATE memory_facts SET visibility = 'private' WHERE id = 'a'",
		);
		expect(
			await filterConsolidatedEvidence(db, { organizationId: ORG }, [
				await observation(),
				await summary(),
			]),
		).toEqual([]);
	});
	it("holds cached claims on a directly written contradiction before reflection", async () => {
		const { sqlite, db, fact, observation, summary } = setup();
		await fact("a", "Orchard uses Mondays.");
		await fact("b", "Orchard uses Tuesdays.");
		await consolidateMemory(db, { organizationId: ORG });
		sqlite.exec(
			"INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type) VALUES ('direct-conflict', 'a', 'b', 'contradicts')",
		);
		expect(
			await filterConsolidatedEvidence(db, { organizationId: ORG }, [
				await observation(),
				await summary(),
			]),
		).toEqual([]);
	});
	it("summarizes separate topics for one accepted entity", async () => {
		const { db, fact, heads } = setup();
		await db.insert(memoryEntities).values({
			id: "orchard-repo",
			organizationId: ORG,
			entityType: "repository",
			displayName: "Orchard",
			normalizedName: "orchard",
		});
		for (const [id, topic] of [
			["a", "orchard:build"],
			["b", "orchard:build"],
			["c", "orchard:test"],
			["d", "orchard:test"],
		] as const) {
			await fact(id, `Orchard ${id} evidence.`, ORG, { topic });
			await db.insert(memoryEntityMentions).values({
				id: `mention-${id}`,
				organizationId: ORG,
				occurrenceKey: id,
				sourceFactId: id,
				surfaceForm: "Orchard",
				normalizedForm: "orchard",
				proposedType: "repository",
				extractor: "fictional-fixture",
				extractorVersion: "1",
				confidence: 1,
			});
			await db.insert(memoryEntityResolutions).values({
				id: `resolution-${id}`,
				organizationId: ORG,
				mentionId: `mention-${id}`,
				entityId: "orchard-repo",
				decisionId: `decision-${id}`,
				resolutionKind: "linked",
				confidence: 1,
				validFrom: "2026-09-01T00:00:00Z",
			});
		}
		await consolidateMemory(db, { organizationId: ORG });
		const rows = await heads();
		expect(rows).toHaveLength(2);
		const summary = rows.find(
			(row) => readConsolidation(row)?.kind === "standing_summary",
		)!;
		expect(readConsolidation(summary)).toMatchObject({
			entityKey: "entity:orchard-repo",
			evidence: { supportCount: 4 },
		});
		expect(readConsolidation(summary)?.observationIds).toHaveLength(1);
		await invalidateFact(db, { organizationId: ORG }, "a");
		expect(
			(await heads()).find((row) => row.id === summary.id)?.content,
		).not.toContain("Orchard a evidence.");
	});
	it("makes progress beyond the newest ten topics on repeated bounded runs", async () => {
		const { db, fact, heads } = setup();
		for (let i = 0; i < 12; i++) {
			await fact(`topic-${i}-a`, `Orchard ${i} evidence A.`, ORG, {
				topic: `orchard:${i}`,
			});
			await fact(`topic-${i}-b`, `Orchard ${i} evidence B.`, ORG, {
				topic: `orchard:${i}`,
			});
		}
		await consolidateMemory(db, { organizationId: ORG });
		await consolidateMemory(db, { organizationId: ORG });
		expect(
			(await heads()).filter(
				(row) => readConsolidation(row)?.kind === "observation",
			),
		).toHaveLength(12);
	});
	it("consolidates independent source identities sharing an observation topic and deduplicates repeated statements", async () => {
		const { db, fact, history, observation } = setup();
		await fact("a", "Orchard uses batches.", ORG, {
			topic: "source:one",
			observationTopic: TOPIC,
		});
		await fact("b", "Orchard uses batches.", ORG, {
			topic: "source:two",
			observationTopic: TOPIC,
		});
		await Promise.all([
			consolidateMemory(db, { organizationId: ORG }, { topicKey: TOPIC }),
			consolidateMemory(db, { organizationId: ORG }, { topicKey: TOPIC }),
		]);
		const row = await observation();
		expect(row.content).toBe("Orchard uses batches.");
		expect(readConsolidation(row)?.evidence.supportCount).toBe(2);
		expect(await history()).toHaveLength(2);
	});
	it("never resurrects an archived observation or uses it in a standing summary", async () => {
		const { db, fact, heads, history, observation, summary } = setup();
		await fact("a", "Orchard uses batches.");
		await fact("b", "Orchard runs tests.");
		await consolidateMemory(db, { organizationId: ORG });
		const old = await observation();
		await updateFact(db, { organizationId: ORG }, old.id, {
			archivedAt: "2026-10-01T00:00:00Z",
		});
		await fact("c", "Orchard uses checks.");
		await consolidateMemory(db, { organizationId: ORG });
		expect((await heads()).some((row) => row.id === old.id)).toBe(false);
		expect(readConsolidation(await summary())?.state).toBe("retracted");
		const retained = (await history()).find((row) => row.id === old.id);
		expect(retained?.archivedAt).toBe("2026-10-01T00:00:00Z");
	});
	it("cites a contradictory source with a different topic key and refreshes when that source is retracted", async () => {
		const { db, fact, observation, summary } = setup();
		await fact("a", "Orchard builds on Mondays.");
		await fact("b", "Orchard runs tests.");
		await consolidateMemory(db, { organizationId: ORG });
		await fact("c", "Orchard never builds on Mondays.", ORG, {
			topic: "orchard:new-report",
		});
		await createEdge(
			db,
			{ organizationId: ORG },
			{
				id: "cross-topic-conflict",
				sourceFactId: "c",
				targetFactId: "a",
				relationType: "contradicts",
			},
		);
		const disputed = await observation();
		expect(readConsolidation(disputed)).toMatchObject({
			state: "disputed",
			evidence: {
				state: "held",
				sources: expect.arrayContaining([
					expect.objectContaining({ id: "a" }),
					expect.objectContaining({ id: "c" }),
				]),
			},
		});
		expect(disputed.content).toContain("Orchard never builds on Mondays.");
		expect(readConsolidation(await summary())?.state).toBe("retracted");
		await invalidateFact(db, { organizationId: ORG }, "c");
		expect(readConsolidation(await observation())?.state).toBe("live");
		expect((await summary()).content).toBe(
			"Orchard builds on Mondays. Orchard runs tests.",
		);
	});
	it("uses indexed citation and fact lookups for Home recall and source refresh", async () => {
		const plans: string[] = [];
		const { sqlite, db, fact, summary } = setup((query, sqlite) => {
			if (!/^select/i.test(query)) return;
			const bindings = Array.from(query.matchAll(/\?/g), () => null);
			const rows = sqlite
				.prepare(`EXPLAIN QUERY PLAN ${query}`)
				.all(...bindings) as Array<{ detail: string }>;
			plans.push(...rows.map(({ detail }) => detail));
		});
		const insert = sqlite.prepare(
			"INSERT INTO memory_facts (id,organization_id,content,fact_type,status,visibility,metadata) VALUES (?,?,'Unrelated evidence','technical','active','org','{}')",
		);
		for (let i = 0; i < 2000; i++) insert.run(`unrelated-${i}`, ORG);
		await fact("a", "Orchard uses batches.");
		await fact("b", "Orchard tests batches.");
		await consolidateMemory(db, scope, { topicKey: TOPIC });
		const expected = await summary();
		const raw = await db
			.select()
			.from(memoryFacts)
			.where(eq(memoryFacts.id, "a"));
		plans.length = 0;
		expect(await preferConsolidatedFacts(db, scope, raw)).toEqual([expected]);
		const recallPlan = plans.splice(0).join("\n");
		expect(recallPlan).toMatch(/SEARCH (?:memory_facts|f)\b[^\n]*\(id=\?\)/);

		sqlite.exec(
			"UPDATE memory_facts SET content = 'Orchard uses smaller batches.' WHERE id = 'a'",
		);
		await refreshConsolidatedForFact(db, scope, "a");
		const refreshPlan = plans.join("\n");
		expect((await summary()).content).toBe(
			"Orchard uses smaller batches. Orchard tests batches.",
		);

		for (const plan of [recallPlan, refreshPlan]) {
			expect(plan).toMatch(
				/SEARCH memory_fact_citations\b[^\n]*\(organization_id=\? AND cited_fact_id=\?\)/,
			);
			expect(plan).not.toMatch(/SCAN (?:memory_facts|f|citation)\b/);
		}
	});
});
