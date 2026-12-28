/** Offline quality/latency eval. No model calls or tenant writes. */
import { createMigratedPostgres } from "../../../packages/db/src/test/test-postgres";
import setupTestPostgres from "../../../packages/db/src/test/postgres-global-setup";
import { searchFactsWithVisibility } from "../../../packages/db/src/queries/memory-graph/fact-search";
import { recallTerms } from "../../../packages/db/src/queries/memory-graph/lexical-recall-terms";
import type { MemoryFact } from "../../../packages/db/src/schema/memory-facts";
import { recallMemoryFacts } from "../../../apps/api/src/services/memory-hybrid-recall";
import fixture from "./fixture.json";

// Freeze the scorer used before hybrid recall (removed from production in 5f89ac6ff7).
function legacyRecallScore(fact: MemoryFact, query: string): number {
	const terms = recallTerms(query);
	const text = `${fact.summary ?? ""}\n${fact.content}`.toLowerCase();
	return (
		(terms.length
			? terms.filter((term) => text.includes(term)).length / terms.length
			: 0) *
			0.65 +
		fact.confidence * 0.35 +
		(fact.priority === "core" ? 0.2 : 0)
	);
}

const stopPostgres = await setupTestPostgres();
await using server = { [Symbol.asyncDispose]: stopPostgres };
const store = await createMigratedPostgres();
await using postgres = { ...store, [Symbol.asyncDispose]: store.close };
const { db, engine } = postgres;
await engine.exec(
	"INSERT INTO organizations (id, name, slug) VALUES ('fictional-larch', 'Larch', 'fictional-larch')",
);
for (const fact of fixture.facts)
	await engine.query(
		`INSERT INTO memory_facts (id, organization_id, content, fact_type, confidence, visibility, review_status,
			memory_scope, use_policy, valid_from, created_at)
		 VALUES ($1, 'fictional-larch', $2, 'technical', $3, 'org', 'confirmed', 'org', 'can_use_as_evidence', $4, $4)`,
		[fact.id, fact.content, fact.confidence, fact.validFrom],
	);
for (const entity of fixture.entities) {
	await engine.query(
		`INSERT INTO memory_entities (id, organization_id, entity_type, display_name, normalized_name, created_at, updated_at)
		 VALUES ($1, 'fictional-larch', 'project', $2, $3, '2026-09-01', '2026-09-01')`,
		[entity.id, entity.name, entity.name.toLowerCase()],
	);
	await engine.query(
		`INSERT INTO memory_entity_mentions (id, organization_id, occurrence_key, source_fact_id, surface_form,
			normalized_form, proposed_type, extractor, extractor_version, confidence, created_at)
		 VALUES ($1, 'fictional-larch', $1, $2, $3, $4, 'project', 'fixture', '1', 1, '2026-09-01')`,
		[entity.id, entity.factId, entity.name, entity.name.toLowerCase()],
	);
	await engine.query(
		`INSERT INTO memory_entity_resolution_decisions (id, organization_id, client_proposal_key, operation,
			mention_id, target_entity_id, status, confidence, rationale, proposed_by_type, proposed_by_id,
			expected_mention_version, expected_entity_version, inverse, proposed_at, reviewed_by_type, reviewed_by_id, reviewed_at, applied_at)
		 VALUES ($1, 'fictional-larch', $1, 'link_mention', $1, $1, 'accepted', 1, 'Fixture', 'user', 'fixture', 0,
			0, '{}', '2026-09-01', 'user', 'fixture-reviewer', '2026-09-01', '2026-09-01')`,
		[entity.id],
	);
	await engine.query(
		`INSERT INTO memory_entity_resolution_heads (mention_id, organization_id, version,
			current_resolution_id, current_entity_id, last_decision_id)
		 VALUES ($1, 'fictional-larch', 1, $1, $1, $1)`,
		[entity.id],
	);
	await engine.query(
		`INSERT INTO memory_entity_resolutions (id, organization_id, mention_id, entity_id, decision_id,
			resolution_kind, confidence, valid_from, created_at)
		 VALUES ($1, 'fictional-larch', $1, $1, $1, 'linked', 1, '2026-09-01', '2026-09-01')`,
		[entity.id],
	);
}
for (const [i, edge] of fixture.edges.entries())
	await engine.query(
		"INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type) VALUES ($1, $2, $3, $4)",
		[`edge-${i}`, edge.source, edge.target, edge.relation],
	);
const rounds = Number(process.argv[2] ?? 10);
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 100)
	throw new Error("rounds must be 1..100");
const result: Record<string, unknown> = {
	fixture: {
		facts: fixture.facts.length,
		queries: fixture.queries.length,
		rounds,
	},
	mode: "offline migrated Postgres; semantic and reranker unavailable; no Cloud latency claim",
};
for (const mode of ["before", "after"] as const) {
	const samples: number[] = [];
	let recall = 0,
		mrr = 0;
	const details = [];
	for (let round = 0; round < rounds; round++)
		for (const test of fixture.queries) {
			const start = performance.now();
			const ids =
				mode === "before"
					? (
							await searchFactsWithVisibility(db, {
								organizationId: "fictional-larch",
								visibilityTediId: "fictional-tedi",
								limit: 100,
								minConfidence: 0.3,
							})
						)
							.map((fact) => ({
								id: fact.id,
								score: legacyRecallScore(fact, test.query),
							}))
							.sort((a, b) => b.score - a.score)
							.slice(0, 5)
							.map((x) => x.id)
					: (
							await recallMemoryFacts(db, {
								organizationId: "fictional-larch",
								tediId: "fictional-tedi",
								query: test.query,
								now: fixture.now,
								topK: 5,
							})
						).map((x) => x.factId);
			samples.push(performance.now() - start);
			const hits = test.expected.filter((id) => ids.includes(id)).length;
			recall += hits / test.expected.length;
			const rank = ids.findIndex((id) => test.expected.includes(id));
			mrr += rank < 0 ? 0 : 1 / (rank + 1);
			if (round === 0)
				details.push({ query: test.query, expected: test.expected, ids });
		}
	samples.sort((a, b) => a - b);
	result[mode] = {
		recallAt5: recall / samples.length,
		mrrAt5: mrr / samples.length,
		p50Ms: samples[Math.ceil(samples.length * 0.5) - 1],
		p95Ms: samples[Math.ceil(samples.length * 0.95) - 1],
		details,
	};
}
console.log(JSON.stringify(result, null, 2));
