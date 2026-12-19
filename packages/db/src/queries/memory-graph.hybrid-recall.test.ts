import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { memoryFacts } from "../schema/memory-facts";
import { memoryEdges } from "../schema/memory-edges";
import {
	memoryEntities,
	memoryEntityMentions,
	memoryEntityResolutions,
	memoryEntityAliases,
} from "../schema/memory-entities";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import {
	pruneExpiredFactRecall,
	graphRecall,
	hydrateRecall,
	recordRecallAccess,
	temporalRecall,
} from "./memory-graph/hybrid-recall";
import { lexicalRecall } from "./memory-graph/lexical-recall";
import { recallWindow } from "./memory-graph/recall-window";

const migrations = [
	"20261018155133_memory-fact-hybrid-recall",
	"20261018170409_memory-recall-time-ranges",
	"20261018172259_memory-fact-hybrid-recall-projection",
	"20261121181929_memory-recall-term-vocabulary",
].map((name) =>
	readFileSync(
		new URL(`../../drizzle/${name}/migration.sql`, import.meta.url),
		"utf8",
	),
);
const scope = {
	organizationId: "fictional-a",
	tediId: "tedi-a",
	now: "2026-10-18T12:00:00.000Z",
};
const liveScope = {
	organizationId: scope.organizationId,
	tediId: scope.tediId,
};

function fixture(onPrepare?: (query: string) => void) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(
		schemaDdl(
			memoryFacts,
			memoryEdges,
			memoryEntities,
			memoryEntityMentions,
			memoryEntityResolutions,
			memoryEntityAliases,
		),
	);
	for (const migration of migrations) sqlite.exec(migration);
	const db = createDbClient(createD1Facade(sqlite, { onPrepare }));
	const add = (
		id: string,
		content: string,
		org = "fictional-a",
		more: Record<string, string> = {},
	) => {
		sqlite
			.prepare(
				`INSERT INTO memory_facts(id,organization_id,content,fact_type,visibility,confidence,valid_from,created_at,review_status,memory_scope,use_policy) VALUES (?,?,?,'technical','org',0.8,'2026-10-17','2026-10-17','confirmed','org','can_use_as_evidence')`,
			)
			.run(id, org, content);
		for (const [column, value] of Object.entries(more))
			sqlite
				.prepare(`UPDATE memory_facts SET ${column}=? WHERE id=?`)
				.run(value, id);
	};
	return { sqlite, db, add };
}

function recallIds(rows: { factId: string }[]) {
	return rows.map((row) => row.factId);
}

function queryPlanFixture() {
	const prepared: string[] = [];
	const { sqlite, db, add } = fixture((query) => prepared.push(query));
	const explain = (resultAlias: string) => {
		const query = prepared.find((statement) => statement.includes(resultAlias));
		if (!query) throw new Error(`No prepared recall query for ${resultAlias}`);
		return sqlite
			.prepare(`EXPLAIN QUERY PLAN ${query}`)
			.all(...Array(query.match(/\?/g)?.length ?? 0).fill(null))
			.map((row) => String(row.detail))
			.join("\n");
	};
	return { sqlite, db, add, explain };
}

describe("canonical hybrid recall D1 queries", () => {
	it("finds a filtered fact ranked below many unfiltered matches", async () => {
		const { db, add } = fixture();
		for (let i = 0; i < 230; i++)
			add(`noise-${i}`, `cobalt cobalt cobalt note ${i}`);
		add(
			"decision",
			"We chose the cobalt supplier after a long review",
			"fictional-a",
			{ fact_type: "decision" },
		);
		expect(
			recallIds(
				await lexicalRecall(
					db,
					{ ...liveScope, factTypes: ["decision"] },
					"cobalt",
				),
			),
		).toEqual(["decision"]);
	});
	it("finds a rare lexical match in a long message without leaking a foreign match", async () => {
		const { db, add } = fixture();
		const common =
			"please could you check what we decided about the work today and tell me";
		for (let i = 0; i < 200; i++) add(`common-${i}`, `${common} filler ${i}`);
		add("target", "The cobalt vessel ships from Rotterdam");
		add("foreign", "cobalt vessel rotterdam", "fictional-b");
		const recalled = await lexicalRecall(
			db,
			liveScope,
			`${common} about the cobalt vessel from rotterdam`,
		);
		expect(recallIds(recalled)).toEqual(["target"]);
	});
	it("records bounded tenant-fenced recall access without increasing confidence", async () => {
		const { db, add, sqlite } = fixture();
		add("a-local", "cobalt");
		add("b-foreign", "cobalt foreign", "fictional-b");
		add("c-over-budget", "cobalt");
		const accessState = sqlite.prepare(
			"SELECT id, last_accessed_at, access_count, confidence FROM memory_facts ORDER BY id",
		);
		const before = accessState.all();
		await recordRecallAccess(db, liveScope, ["a-local"], false);
		expect(accessState.all()).toEqual(before);

		await recordRecallAccess(db, liveScope, [
			"a-local",
			"b-foreign",
			...Array.from({ length: 180 }, (_, i) => `absent-${i}`),
			"c-over-budget",
		]);
		expect(accessState.all()).toEqual([
			{ ...before[0], access_count: 1, last_accessed_at: expect.any(String) },
			...before.slice(1),
		]);
	});
	it("keeps the recall projection synchronized while retaining full historical and graph search", async () => {
		const { db, sqlite, add } = fixture();
		add("current", "cobalt current");
		add("graph", "cobalt anchor", undefined, { memory_scope: "graph" });
		add("ended", "cobalt ended", undefined, {
			valid_from: "1999-01-01",
			created_at: "1999-01-01",
			valid_to: "2000-01-01",
		});
		expect(
			recallIds(
				await lexicalRecall(
					db,
					{ ...scope, now: "1999-06-01T00:00:00.000Z" },
					"cobalt",
				),
			),
		).toEqual(["ended"]);
		expect(
			sqlite
				.prepare(
					"SELECT fact_id FROM memory_fact_fts_recall WHERE organization_id='fictional-a' ORDER BY fact_id",
				)
				.all(),
		).toEqual([{ fact_id: "current" }]);
		expect(recallIds(await lexicalRecall(db, liveScope, "cobalt"))).toEqual([
			"current",
		]);
		expect(
			recallIds(
				await lexicalRecall(
					db,
					{ ...liveScope, includeGraphAnchors: true },
					"cobalt",
				),
			).sort(),
		).toEqual(["current", "graph"]);
		sqlite.exec(
			"UPDATE memory_facts SET archived_at='2026-10-18' WHERE id='current'",
		);
		expect(await lexicalRecall(db, liveScope, "cobalt")).toEqual([]);
		sqlite.exec(
			"UPDATE memory_facts SET archived_at=NULL, content='amber current' WHERE id='current'",
		);
		expect(await lexicalRecall(db, liveScope, "cobalt")).toEqual([]);
		expect(recallIds(await lexicalRecall(db, liveScope, "amber"))).toEqual([
			"current",
		]);
		sqlite.exec(
			"INSERT INTO memory_fact_fts_recall(rowid,fact_id,organization_id,text,entity_names) SELECT rowid,fact_id,organization_id,text,entity_names FROM memory_fact_search_documents WHERE fact_id='ended'",
		);
		expect(await pruneExpiredFactRecall(db, liveScope)).toBe(1);
		expect(await pruneExpiredFactRecall(db, liveScope)).toBe(0);
		sqlite.exec(
			"UPDATE memory_facts SET valid_to='2999-01-01' WHERE id='ended'",
		);
		expect(recallIds(await lexicalRecall(db, liveScope, "ended"))).toEqual([
			"ended",
		]);
		sqlite.exec("DELETE FROM memory_facts WHERE id='ended'");
		expect(await lexicalRecall(db, liveScope, "ended")).toEqual([]);
		expect(
			sqlite
				.prepare("SELECT fact_id FROM memory_fact_fts ORDER BY fact_id")
				.all(),
		).toEqual([{ fact_id: "current" }, { fact_id: "graph" }]);
	});
	it("seeks tenant time ranges before canonical eligibility checks", async () => {
		const { db, add, explain } = queryPlanFixture();
		add("recent", "cobalt launch");
		add("foreign", "cobalt launch", "fictional-b");
		expect(recallIds(await temporalRecall(db, scope, "yesterday"))).toEqual([
			"recent",
		]);
		const plan = explain("temporal_fact_id");
		expect(plan).toContain("idx_memory_facts_org_recall_time");
		expect(plan).toContain("idx_memory_facts_org_recall_until");
		expect(plan).not.toContain("idx_memory_facts_archived");
	});
	it("seeks incident edges and replacement facts for lexical eligibility", async () => {
		const { db, add, sqlite, explain } = queryPlanFixture();
		add("usable", "cobalt");
		add("unrelated", "amber");
		sqlite.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<3000)
			INSERT INTO memory_edges(id,source_fact_id,target_fact_id,relation_type)
			SELECT 'edge-'||i,'unrelated','absent-'||i,
			CASE WHEN i%2=0 THEN 'supersedes' ELSE 'contradicts' END FROM n;
			ANALYZE;`);
		await lexicalRecall(db, liveScope, "cobalt");
		const plan = explain("lexical_score");
		expect(plan).toMatch(/SEARCH memory_edges .*\(source_fact_id=\?\)/);
		expect(plan).toMatch(/SEARCH memory_edges .*\(target_fact_id=\?\)/);
		expect(plan).toMatch(/SEARCH newer .*\(id=\?\)/);
		expect(plan).not.toMatch(/^SCAN (e|newer|memory_edges)\b/m);
	});
	it("filters inactive BM25 matches before limiting candidates", async () => {
		const { db, add } = fixture();
		for (let i = 0; i < 520; i++)
			add(`inactive-${i}`, "cobalt", undefined, { valid_to: "2026-10-17" });
		add("usable", "cobalt launch instructions remain available after archival");
		expect(recallIds(await lexicalRecall(db, scope, "cobalt"))).toEqual([
			"usable",
		]);
	});
	it("uses the evidence lane's validator for lessons recalled through the shared fact path", async () => {
		const { db, sqlite, add } = fixture();
		add("source", "cobalt deployment evidence", undefined, {
			valid_to: "2026-10-17",
		});
		add("lesson", "cobalt deployment rule", undefined, {
			metadata: JSON.stringify({
				learningFeed: {
					autoConfirmed: true,
					evidence: {
						version: 1,
						state: "live",
						supportCount: 1,
						sources: [
							{
								kind: "fact",
								id: "source",
								quote: "cobalt deployment evidence",
							},
						],
					},
				},
			}),
		});
		expect(await hydrateRecall(db, scope, ["lesson"])).toEqual([]);
		expect(
			sqlite
				.prepare(
					"SELECT json_extract(metadata, '$.learningFeed.evidence.state') AS state FROM memory_facts WHERE id='lesson'",
				)
				.get(),
		).toEqual({ state: "held" });
		expect(await lexicalRecall(db, scope, "cobalt")).toEqual([]);
	});
	it("recalls the exact numbered vessel despite an invalidated contradiction", async () => {
		const { db, sqlite, add } = fixture();
		add("alpha-current", "Vessel-3 launch uses Opal Dock");
		add("zulu-old", "Vessel-3 launch used Quartz Dock", undefined, {
			valid_to: "2026-10-17",
		});
		add("other-vessel", "Vessel-4 departs from Quartz Dock");
		sqlite.exec(
			"INSERT INTO memory_edges(id,source_fact_id,target_fact_id,relation_type) VALUES ('s','alpha-current','zulu-old','supersedes'),('c','alpha-current','zulu-old','contradicts')",
		);
		expect(recallIds(await lexicalRecall(db, scope, "Vessel-3"))).toEqual([
			"alpha-current",
		]);
	});
	it("filters ineligible lexical hits and hydrates replacement history", async () => {
		const { sqlite, db, add } = fixture();
		add("old", "cobalt obsolete");
		add("new", "cobalt current", undefined, { valid_from: "2026-10-18" });
		add("invalid", "cobalt invalid", undefined, { valid_to: "2026-10-16" });
		add("future", "cobalt future", undefined, { valid_from: "2027-01-01" });
		add("private", "cobalt private", undefined, {
			visibility: "private",
			tedi_id: "other",
		});
		add("expired", "cobalt expired", undefined, {
			metadata: '{"expiresAt":"2026-10-16"}',
		});
		add("superseded", "cobalt superseded");
		sqlite.exec(
			"INSERT INTO memory_edges(id,source_fact_id,target_fact_id,relation_type) VALUES ('c','old','new','contradicts'),('s','new','superseded','supersedes')",
		);
		const hydrated = await hydrateRecall(db, scope, [
			"old",
			"new",
			"invalid",
			"future",
			"private",
			"expired",
			"superseded",
		]);
		expect(
			hydrated.map(({ id, replacesFactIds }) => ({
				id,
				replacesFactIds: replacesFactIds.sort(),
			})),
		).toEqual([{ id: "new", replacesFactIds: ["old", "superseded"] }]);
		expect(recallIds(await lexicalRecall(db, scope, "cobalt"))).toEqual([
			"new",
		]);
	});
	it("hydrates external IDs through primary keys with tenant scope and bounded parameters", async () => {
		const { db, add, explain } = queryPlanFixture();
		add("a", "cobalt");
		add("b", "cobalt", "fictional-b");
		expect(
			(
				await hydrateRecall(db, scope, [
					"b",
					"a",
					...Array.from({ length: 180 }, (_, i) => `absent-${i}`),
				])
			).map((f) => f.id),
		).toEqual(["a"]);
		const plan = explain("replaces_fact_ids");
		expect(plan).toMatch(/SEARCH memory_facts .*\(id=\?\)/);
		expect(plan).not.toContain("idx_memory_facts_archived");
	});
	it("uses accepted entity names for BM25 and one-hop graph recall, and syncs renames/revocations", async () => {
		const { sqlite, db, add } = fixture();
		add("seed", "refinery planning");
		add("hop", "delivery deadline", undefined, { confidence: "0.6" });
		add("other", "cross tenant", "fictional-b");
		sqlite.exec(`INSERT INTO memory_entities(id,organization_id,entity_type,display_name,normalized_name,created_at,updated_at) VALUES ('ent','fictional-a','organization','Cobalt Foundry','cobalt foundry','2026-10-17','2026-10-17');
		INSERT INTO memory_entity_mentions(id,organization_id,occurrence_key,source_fact_id,surface_form,normalized_form,proposed_type,extractor,extractor_version,confidence,created_at) VALUES ('mention','fictional-a','one','seed','Cobalt','cobalt','organization','fixture','1',0.9,'2026-10-17');
		INSERT INTO memory_entity_resolutions(id,organization_id,mention_id,entity_id,decision_id,resolution_kind,confidence,valid_from,created_at) VALUES ('resolution','fictional-a','mention','ent','decision','linked',0.9,'2026-10-17','2026-10-17');
		INSERT INTO memory_edges(id,source_fact_id,target_fact_id,relation_type) VALUES ('hop','seed','hop','related_to'),('bad','seed','other','related_to');`);
		expect(recallIds(await lexicalRecall(db, liveScope, "Cobalt"))).toEqual([
			"seed",
		]);
		expect(recallIds(await graphRecall(db, scope, "Cobalt Foundry"))).toEqual([
			"seed",
			"hop",
		]);
		expect(await graphRecall(db, scope, "Cobalt Foundry2")).toEqual([]);
		sqlite.exec(
			"UPDATE memory_facts SET memory_scope='graph',use_policy='do_not_inject_automatically' WHERE id='seed'",
		);
		expect(recallIds(await graphRecall(db, scope, "Cobalt Foundry"))).toEqual([
			"hop",
		]);
		sqlite.exec(
			"UPDATE memory_facts SET memory_scope='org',use_policy='can_use_as_evidence',visibility='private',tedi_id='another-tedi' WHERE id='seed'",
		);
		expect(await graphRecall(db, scope, "Cobalt Foundry")).toEqual([]);
		sqlite.exec(
			"UPDATE memory_facts SET visibility='org',tedi_id=NULL WHERE id='seed'",
		);
		sqlite.exec(
			"UPDATE memory_entities SET display_name='Amber Foundry' WHERE id='ent'",
		);
		expect(await lexicalRecall(db, liveScope, "Cobalt")).toEqual([]);
		expect(recallIds(await lexicalRecall(db, liveScope, "Amber"))).toEqual([
			"seed",
		]);
		sqlite.exec(
			"UPDATE memory_entity_resolutions SET status='revoked',valid_to='2026-10-18' WHERE id='resolution'",
		);
		expect(await lexicalRecall(db, liveScope, "Amber")).toEqual([]);
	});
	it("reads calendar cues as UTC windows and rejects invalid or incidental dates", () => {
		const now = new Date(scope.now); // Sunday 2026-10-18
		for (const [query, from, to] of [
			["yesterday", "2026-10-17", "2026-10-18"],
			["notes from 3rd of Oct", "2026-10-03", "2026-10-04"],
			["December 24", "2025-12-24", "2025-12-25"],
			["what changed in September?", "2026-09-01", "2026-10-01"],
			["2 days ago", "2026-10-16", "2026-10-17"],
			["anything new this week", "2026-10-12", "2026-10-19"],
			["yesterday, not 2026-10-01", "2026-10-01", "2026-10-02"],
		] as const)
			expect(recallWindow(query, now), query).toEqual({
				from: `${from}T00:00:00.000Z`,
				to: `${to}T00:00:00.000Z`,
			});

		for (const query of [
			"on 2026-02-30",
			"Feb 30",
			"October planning notes",
			"we may 2x the budget",
		])
			expect(recallWindow(query, now), query).toBeUndefined();
	});
});
