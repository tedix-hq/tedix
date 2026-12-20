import { recordMemoryEntityMention } from "./memory-entity-mentions";
import {
	proposeMemoryEntityResolution,
	reviewMemoryEntityResolutionProposal,
} from "./memory-entity-resolution";
import { createMigratedPostgres } from "../test/test-postgres";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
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

function d1Fixture() {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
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
	const db = createDbClient(createD1Facade(sqlite));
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

async function fixture() {
	const reads: { query: string; params: unknown[] }[] = [];
	const { db, engine, close } = await createMigratedPostgres(
		(query, params) => {
			if (/^select|^with/i.test(query)) reads.push({ query, params });
		},
	);
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug)
			VALUES ('fictional-a', 'Example', 'example'), ('fictional-b', 'Other', 'other');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES
			('tedi-a', 'fictional-a', 'Example', 'example'),
			('other', 'fictional-a', 'Peer', 'peer'),
			('another-tedi', 'fictional-a', 'Another peer', 'another-peer');
	`);
	const add = (
		id: string,
		content: string,
		org = "fictional-a",
		more: Partial<
			Record<
				| "fact_type"
				| "memory_scope"
				| "valid_from"
				| "created_at"
				| "valid_to"
				| "metadata"
				| "visibility"
				| "tedi_id"
				| "confidence",
				string
			>
		> = {},
	) => {
		const fields = {
			fact_type: "technical",
			visibility: "org",
			confidence: "0.8",
			valid_from: "2026-10-17",
			created_at: "2026-10-17",
			review_status: "confirmed",
			memory_scope: "org",
			use_policy: "can_use_as_evidence",
			...more,
		};
		const names = Object.keys(fields);
		const values = Object.entries(fields).map(([field, value]) =>
			field === "metadata" ? JSON.parse(value) : value,
		);
		return engine.query(
			`INSERT INTO memory_facts (id, organization_id, content, ${names.join(", ")})
			 VALUES ($1, $2, $3, ${names.map((_, i) => "$" + (i + 4)).join(", ")})`,
			[id, org, content, ...values],
		);
	};
	const explain = async (resultAlias: string) => {
		const read = reads.find(({ query }) => query.includes(resultAlias));
		if (!read) throw new Error(`No prepared recall query for ${resultAlias}`);
		await engine.exec("SET enable_seqscan = off");
		const { rows } = await engine.query<{ "QUERY PLAN": string }>(
			`EXPLAIN ${read.query}`,
			read.params,
		);
		return rows.map((row) => row["QUERY PLAN"]).join("\n");
	};
	return { db, engine, add, explain, reads };
}

describe("canonical hybrid recall queries", () => {
	it("finds a filtered fact ranked below many unfiltered matches", async () => {
		const { db, add } = await fixture();
		for (let i = 0; i < 230; i++)
			await add(`noise-${i}`, `cobalt cobalt cobalt note ${i}`);
		await add(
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
		const { db, add } = await fixture();
		const common =
			"please could you check what we decided about the work today and tell me";
		for (let i = 0; i < 200; i++)
			await add(`common-${i}`, `${common} filler ${i}`);
		await add("target", "The cobalt vessel ships from Rotterdam");
		await add("foreign", "cobalt vessel rotterdam", "fictional-b");
		const recalled = await lexicalRecall(
			db,
			liveScope,
			`${common} about the cobalt vessel from rotterdam`,
		);
		expect(recallIds(recalled)).toEqual(["target"]);
	});
	it("records bounded tenant-fenced recall access without increasing confidence", async () => {
		const { db, add, engine } = await fixture();
		await add("a-local", "cobalt");
		await add("b-foreign", "cobalt foreign", "fictional-b");
		await add("c-over-budget", "cobalt");
		const accessState = async () =>
			(
				await engine.query(
					"SELECT id, last_accessed_at, access_count::int, confidence FROM memory_facts ORDER BY id",
				)
			).rows;
		const before = await accessState();
		await recordRecallAccess(db, liveScope, ["a-local"], false);
		expect(await accessState()).toEqual(before);

		await recordRecallAccess(db, liveScope, [
			"a-local",
			"b-foreign",
			...Array.from({ length: 180 }, (_, i) => `absent-${i}`),
			"c-over-budget",
		]);
		expect(await accessState()).toEqual([
			{ ...before[0], access_count: 1, last_accessed_at: expect.any(String) },
			...before.slice(1),
		]);
	});
	it("keeps the D1 FTS projection synchronized while retaining full historical and graph search", async () => {
		const { db, sqlite, add } = d1Fixture();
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
		const { db, add, explain, reads } = await fixture();
		await add("recent", "cobalt launch");
		await add("foreign", "cobalt launch", "fictional-b");
		expect(recallIds(await temporalRecall(db, scope, "yesterday"))).toEqual([
			"recent",
		]);
		const yesterday = await explain("temporal_fact_id");
		expect(yesterday).toContain("idx_memory_facts_org_recall_time");
		expect(yesterday).not.toContain("idx_memory_facts_archived");

		await add("ending", "shipment handover", undefined, {
			valid_to: "2026-10-18T18:00:00Z",
		});
		reads.length = 0;
		expect(recallIds(await temporalRecall(db, scope, "today"))).toEqual([
			"ending",
		]);
		const today = await explain("temporal_fact_id");
		expect(today).toContain("idx_memory_facts_org_recall_until");
		expect(today).not.toContain("idx_memory_facts_archived");
	});
	it("seeks incident edges and replacement facts for lexical eligibility", async () => {
		const { db, add, engine, explain } = await fixture();
		await add("usable", "cobalt");
		await add("unrelated", "amber");
		await engine.exec(`
			INSERT INTO memory_facts (id, organization_id, content, fact_type)
				SELECT 'absent-' || i, 'fictional-a', 'Unrelated', 'technical'
				FROM generate_series(1, 3000) i;
			INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type)
				SELECT 'edge-' || i, 'unrelated', 'absent-' || i,
					CASE WHEN i % 2 = 0 THEN 'supersedes' ELSE 'contradicts' END
				FROM generate_series(1, 3000) i;
		`);
		await lexicalRecall(db, liveScope, "cobalt");
		const plan = await explain("lexical_score");
		expect(plan).toMatch(/Index Cond:.*source_fact_id/);
		expect(plan).toMatch(/Index Cond:.*target_fact_id/);
		expect(plan).toMatch(/memory_facts_pkey/);
		expect(plan).not.toMatch(/Seq Scan on (?:newer|memory_edges)\b/);
	});
	it("filters inactive D1 BM25 matches before limiting candidates", async () => {
		const { db, add } = d1Fixture();
		for (let i = 0; i < 520; i++)
			add(`inactive-${i}`, "cobalt", undefined, {
				valid_to: "2026-10-17",
			});
		add("usable", "cobalt launch instructions remain available after archival");
		expect(recallIds(await lexicalRecall(db, scope, "cobalt"))).toEqual([
			"usable",
		]);
	});
	it("uses the evidence lane's validator for lessons recalled through the shared fact path", async () => {
		const { db, engine, add } = await fixture();
		await add("source", "cobalt deployment evidence", undefined, {
			valid_to: "2026-10-17",
		});
		await add("lesson", "cobalt deployment rule", undefined, {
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
			(
				await engine.query(
					"SELECT metadata #>> '{learningFeed,evidence,state}' AS state FROM memory_facts WHERE id='lesson'",
				)
			).rows[0],
		).toEqual({ state: "held" });
		expect(await lexicalRecall(db, scope, "cobalt")).toEqual([]);
	});
	it("recalls the exact numbered vessel despite an invalidated contradiction", async () => {
		const { db, engine, add } = await fixture();
		await add("alpha-current", "Vessel-3 launch uses Opal Dock");
		await add("zulu-old", "Vessel-3 launch used Quartz Dock", undefined, {
			valid_to: "2026-10-17",
		});
		await add("other-vessel", "Vessel-4 departs from Quartz Dock");
		await engine.exec(
			"INSERT INTO memory_edges(id,source_fact_id,target_fact_id,relation_type) VALUES ('s','alpha-current','zulu-old','supersedes'),('c','alpha-current','zulu-old','contradicts')",
		);
		expect(recallIds(await lexicalRecall(db, scope, "Vessel-3"))).toEqual([
			"alpha-current",
		]);
	});
	it("filters ineligible lexical hits and hydrates replacement history", async () => {
		const { engine, db, add } = await fixture();
		await add("old", "cobalt obsolete");
		await add("new", "cobalt current", undefined, { valid_from: "2026-10-18" });
		await add("invalid", "cobalt invalid", undefined, {
			valid_to: "2026-10-16",
		});
		await add("future", "cobalt future", undefined, {
			valid_from: "2027-01-01",
		});
		await add("private", "cobalt private", undefined, {
			visibility: "private",
			tedi_id: "other",
		});
		await add("expired", "cobalt expired", undefined, {
			metadata: '{"expiresAt":"2026-10-16"}',
		});
		await add("superseded", "cobalt superseded");
		await engine.exec(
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
		const { db, engine, add, explain, reads } = await fixture();
		await add("a", "cobalt");
		await add("b", "cobalt", "fictional-b");
		await engine.exec(`
			INSERT INTO memory_facts (id, organization_id, content, fact_type)
				SELECT 'unrelated-' || i, 'fictional-a', 'Unrelated', 'technical'
				FROM generate_series(1, 1500) AS i;
			ANALYZE memory_facts;
		`);
		expect(
			(
				await hydrateRecall(db, scope, [
					"b",
					"a",
					...Array.from({ length: 180 }, (_, i) => `absent-${i}`),
				])
			).map((f) => f.id),
		).toEqual(["a"]);
		const plan = await explain("replaces_fact_ids");
		expect(plan).toMatch(/Index Cond:.*id.*ANY/);
		expect(
			Math.max(...reads.map(({ params }) => params.length)),
		).toBeLessThanOrEqual(100);
		expect(plan).not.toContain("idx_memory_facts_archived");
	});
	it("uses accepted entity names for BM25 and one-hop graph recall, and syncs renames/revocations", async () => {
		const { sqlite, db, add } = d1Fixture();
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
	it("fences Postgres entity and one-hop recall by tenant and tracks renames and revocations", async () => {
		const { db, engine, add } = await fixture();
		await add("seed", "refinery planning");
		await add("hop", "delivery deadline", undefined, { confidence: "0.6" });
		await add("other", "cross tenant", "fictional-b");
		await engine.exec(`INSERT INTO memory_entities(id,organization_id,entity_type,display_name,normalized_name,created_at,updated_at) VALUES ('ent','fictional-a','organization','Cobalt Foundry','cobalt foundry','2026-10-17','2026-10-17');
			INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type)
				VALUES ('hop', 'seed', 'hop', 'related_to');
			ALTER TABLE memory_edges DISABLE TRIGGER memory_edges_same_org_insert;
			INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type)
				VALUES ('bad', 'seed', 'other', 'related_to');
			ALTER TABLE memory_edges ENABLE TRIGGER memory_edges_same_org_insert;
		`);
		await recordMemoryEntityMention(db, {
			id: "mention",
			organizationId: scope.organizationId,
			occurrenceKey: "one",
			sourceFactId: "seed",
			surfaceForm: "Cobalt",
			proposedType: "organization",
			extractor: "fixture",
			extractorVersion: "1",
			confidence: 0.9,
			createdAt: "2026-10-17T00:00:00Z",
		});
		await proposeMemoryEntityResolution(db, {
			id: "decision",
			clientProposalKey: "decision",
			organizationId: scope.organizationId,
			mentionId: "mention",
			targetEntityId: "ent",
			confidence: 0.9,
			rationale: "Fixture entity match",
			proposedBy: { type: "external_agent", id: "fixture" },
			proposedAt: "2026-10-17T00:00:00Z",
		});
		await reviewMemoryEntityResolutionProposal(db, {
			organizationId: scope.organizationId,
			decisionId: "decision",
			expectedDecisionVersion: 0,
			outcome: "accept",
			reviewer: { type: "user", id: "reviewer" },
			reviewRationale: "Fixture checked",
			resolutionId: "resolution",
			reviewedAt: "2026-10-17T00:01:00Z",
		});
		expect(recallIds(await lexicalRecall(db, liveScope, "Cobalt"))).toEqual([
			"seed",
		]);
		expect(
			recallIds(await graphRecall(db, scope, "Cobalt Foundry")).sort(),
		).toEqual(["hop", "seed"]);
		expect(await graphRecall(db, scope, "Cobalt Foundry2")).toEqual([]);
		await engine.exec(
			"UPDATE memory_facts SET memory_scope='graph',use_policy='do_not_inject_automatically' WHERE id='seed'",
		);
		expect(recallIds(await graphRecall(db, scope, "Cobalt Foundry"))).toEqual([
			"hop",
		]);
		await engine.exec(
			"UPDATE memory_facts SET memory_scope='org',use_policy='can_use_as_evidence',visibility='private',tedi_id='another-tedi' WHERE id='seed'",
		);
		expect(await graphRecall(db, scope, "Cobalt Foundry")).toEqual([]);
		await engine.exec(
			"UPDATE memory_facts SET visibility='org',tedi_id=NULL WHERE id='seed'",
		);
		await engine.exec(
			"UPDATE memory_entities SET display_name='Amber Foundry', normalized_name='amber foundry' WHERE id='ent'",
		);
		expect(await lexicalRecall(db, liveScope, "Cobalt")).toEqual([]);
		expect(recallIds(await lexicalRecall(db, liveScope, "Amber"))).toEqual([
			"seed",
		]);
		await engine.exec(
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
