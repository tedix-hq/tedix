import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { memoryFacts } from "../schema/memory-facts";
import { memoryEdges } from "../schema/memory-edges";
import { learningInteractionEvents } from "../schema/learning-feedback";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import {
	decisionLessonEvidence,
	filterEvidenceBackedLessons,
	holdLessonForRedistillation,
} from "./memory-graph/agent-lesson-evidence";
import { listApprovedAgentLessons } from "./memory-graph/agent-lessons";

const ORG = "fictional-orchard";
function setup(plans: string[] = [], queries: string[] = []) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	for (const table of [memoryFacts, memoryEdges, learningInteractionEvents])
		sqlite.exec(schemaDdl(table));
	const db = createDbClient(
		createD1Facade(
			{
				prepare(query) {
					queries.push(query);
					plans.push(
						...sqlite
							.prepare(`EXPLAIN QUERY PLAN ${query}`)
							.all(...Array((query.match(/\?/g) ?? []).length).fill(null))
							.map((row) => String(row.detail)),
					);
					return sqlite.prepare(query);
				},
				exec: (query) => sqlite.exec(query),
			},
			{ maxBoundParams: 100 },
		),
	);
	const fact = (
		id: string,
		content: string,
		metadata = {},
		org = ORG,
		topic: string | null = null,
	) =>
		sqlite
			.prepare(
				`INSERT INTO memory_facts (id, organization_id, content, fact_type, status, review_status, use_policy, topic_key, visibility, metadata) VALUES (?, ?, ?, 'preference', 'active', 'confirmed', 'requires_user_confirmation', ?, 'org', ?)`,
			)
			.run(id, org, content, topic, JSON.stringify(metadata));
	const event = (
		id: string,
		answer: string,
		kind = "answered",
		at = "2026-10-01T00:00:00Z",
		target = id,
		org = ORG,
	) =>
		sqlite
			.prepare(
				`INSERT INTO learning_interaction_events (id, organization_id, actor_type, actor_id, client_event_id, event_kind, scope_kind, scope_id, surface, target_type, target_id, metadata, occurred_at, created_at) VALUES (?, ?, 'user', 'user-orchard', ?, ?, 'personal', 'user-orchard', 'decision_capture', 'work_interaction', ?, ?, ?, ?)`,
			)
			.run(id, org, id, kind, target, JSON.stringify({ answer }), at, at);
	const lesson = (
		sources: Array<{ kind: string; id: string; quote: string }>,
	) =>
		fact(
			"lesson",
			"Use batches for writes.",
			{
				learningFeed: {
					autoConfirmed: true,
					evidence: {
						version: 1,
						state: "live",
						supportCount: sources.length,
						sources,
					},
				},
			},
			ORG,
			"learning-feed:decision:orchard:general:database",
		);
	const read = () =>
		listApprovedAgentLessons(db, { organizationId: ORG }, "learning-feed:");
	return { db, sqlite, fact, event, lesson, read };
}

describe("lesson evidence lifecycle", () => {
	it("withholds held lessons on repeated reads without sending more updates", async () => {
		const queries: string[] = [];
		const { lesson, read } = setup([], queries);
		lesson([{ kind: "fact", id: "missing", quote: "Use batches." }]);
		expect(await read()).toEqual([]);
		expect(
			queries.filter((q) => q.startsWith('update "memory_facts"')),
		).toHaveLength(1);
		queries.length = 0;
		expect(await read()).toEqual([]);
		expect(await read()).toEqual([]);
		expect(
			queries.filter((q) => q.startsWith('update "memory_facts"')),
		).toEqual([]);
	});
	it.each([undefined, null])(
		"repairs a held lesson with request time %s only once",
		async (redistillRequestedAt) => {
			const queries: string[] = [];
			const { db, sqlite, fact, read } = setup([], queries);
			const metadata = {
				learningFeed: { evidence: { state: "held", redistillRequestedAt } },
			};
			fact("lesson", "Use batches.", metadata, ORG, "learning-feed:database");
			expect(await read()).toEqual([]);
			const stored = JSON.parse(
				String(
					sqlite
						.prepare("SELECT metadata FROM memory_facts WHERE id = 'lesson'")
						.get()?.metadata,
				),
			);
			expect(stored.learningFeed.evidence.redistillRequestedAt).toEqual(
				expect.any(String),
			);
			queries.length = 0;
			expect(await read()).toEqual([]);
			await holdLessonForRedistillation(
				db,
				{ organizationId: ORG },
				"lesson",
				stored,
			);
			expect(
				queries.filter((q) => q.startsWith('update "memory_facts"')),
			).toEqual([]);
		},
	);
	it("does not hold a lesson changed since the caller read its metadata", async () => {
		const { db, sqlite, fact } = setup();
		fact("lesson", "Use batches.", { revision: 2 });
		await holdLessonForRedistillation(db, { organizationId: ORG }, "lesson", {
			revision: 1,
		});
		expect(
			sqlite
				.prepare("SELECT metadata FROM memory_facts WHERE id = 'lesson'")
				.get()?.metadata,
		).toBe('{"revision":2}');
	});
	it("validates a shared event once for the whole lesson request", async () => {
		const plans: string[] = [];
		const { db, event } = setup(plans);
		event("decision", "Always verify before release.");
		const evidence = await decisionLessonEvidence(db, { organizationId: ORG }, [
			"decision",
		]);
		const rows = ["lesson-a", "lesson-b"].map((id) => ({
			id,
			metadata: { learningFeed: { evidence } },
		}));
		plans.length = 0;
		expect(
			await filterEvidenceBackedLessons(db, { organizationId: ORG }, rows),
		).toEqual(rows);
		expect(plans.filter((plan) => plan.startsWith("SEARCH c "))).toHaveLength(
			1,
		);
	});
	it.each([1, 50])(
		"seeks %i cited events by ID and corrections by exact target and time",
		async (count) => {
			const plans: string[] = [];
			const { db, event } = setup(plans);
			const ids = Array.from({ length: count }, (_, i) => `decision-${i}`);
			for (const id of ids) event(id, "Always verify before release.");
			expect(
				(await decisionLessonEvidence(db, { organizationId: ORG }, ids))
					.supportCount,
			).toBe(count);
			expect(plans).toContainEqual(
				expect.stringMatching(
					/SEARCH c USING INDEX idx_learning_event_target_occurred .*target_type=\? AND target_id=\? AND occurred_at>\?/,
				),
			);
			expect(
				plans.filter((plan) =>
					plan.startsWith("SEARCH learning_interaction_events"),
				),
			).toEqual([
				"SEARCH learning_interaction_events USING INDEX sqlite_autoindex_learning_interaction_events_1 (id=?)",
				"SEARCH learning_interaction_events USING INDEX sqlite_autoindex_learning_interaction_events_1 (id=?)",
			]);
			expect(plans).not.toContainEqual(
				expect.stringMatching(/SCAN (?:c|learning_interaction_events)\b/),
			);
		},
	);
	it.each(["valid_to", "archived_at"])(
		"holds and queues a lesson when a source gets %s, without disabling auto-confirmation",
		async (column) => {
			const { sqlite, fact, lesson, read } = setup();
			fact("source", "Use batches for writes.");
			lesson([
				{ kind: "fact", id: "source", quote: "Use batches for writes." },
			]);
			expect((await read()).map((l) => l.id)).toEqual(["lesson"]);
			sqlite.exec(
				`UPDATE memory_facts SET ${column} = '2026-10-02T00:00:00Z' WHERE id = 'source'`,
			);
			expect(await read()).toEqual([]);
			const metadata = JSON.parse(
				String(
					sqlite
						.prepare("SELECT metadata FROM memory_facts WHERE id = 'lesson'")
						.get()?.metadata,
				),
			);
			expect(metadata.learningFeed).toMatchObject({
				autoConfirmed: true,
				evidence: { state: "held" },
			});
			expect(metadata.learningFeed.evidence.redistillRequestedAt).toBeTruthy();
		},
	);
	it.each(["contradicts", "supersedes"])(
		"checks %s edges in the source tenant only",
		async (relation) => {
			const { sqlite, fact, lesson, read } = setup();
			fact("source", "Use batches for writes.");
			fact(
				"correction",
				"Use a single conditional write.",
				{},
				"fictional-other",
			);
			lesson([
				{ kind: "fact", id: "source", quote: "Use batches for writes." },
			]);
			sqlite
				.prepare(
					"INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type, strength) VALUES ('edge', 'correction', 'source', ?, 1)",
				)
				.run(relation);
			expect(await read()).toHaveLength(1);
			sqlite
				.prepare(
					"UPDATE memory_facts SET organization_id = ? WHERE id = 'correction'",
				)
				.run(ORG);
			expect(await read()).toEqual([]);
		},
	);
	it("holds cross-tenant sources", async () => {
		const { fact, lesson, read } = setup();
		fact("source", "Use batches for writes.", {}, "fictional-other");
		lesson([{ kind: "fact", id: "source", quote: "Use batches for writes." }]);
		expect(await read()).toEqual([]);
	});
	it("holds a source changed in place and does not update other facts while queueing", async () => {
		const { sqlite, fact, lesson, read } = setup();
		fact("source", "Use batches for writes.");
		fact("other", "Another fact.", {}, "fictional-other");
		lesson([{ kind: "fact", id: "source", quote: "Use batches for writes." }]);
		sqlite.exec(
			"UPDATE memory_facts SET content = 'Use a conditional update instead.' WHERE id = 'source'",
		);
		expect(await read()).toEqual([]);
		expect(
			sqlite
				.prepare("SELECT metadata FROM memory_facts WHERE id = 'other'")
				.get()?.metadata,
		).toBe("{}");
	});
	it("keeps canonical quotes and counts, excluding decisions superseded by a correction", async () => {
		const { db, event, lesson, read } = setup();
		event(
			"decision-1",
			"Always use batches for writes.",
			"answered",
			"2026-10-01T00:00:00Z",
			"request-1",
		);
		const evidence = await decisionLessonEvidence(db, { organizationId: ORG }, [
			"decision-1",
			"decision-1",
		]);
		expect(evidence).toMatchObject({
			supportCount: 1,
			state: "live",
			sources: [{ id: "decision-1", quote: "Always use batches for writes." }],
		});
		lesson(evidence.sources);
		expect(await read()).toHaveLength(1);
		event(
			"correction-2",
			"Never use batches for this conditional update.",
			"edited",
			"2026-10-02T00:00:00Z",
			"request-1",
		);
		expect(await read()).toEqual([]);
		expect(
			(
				await decisionLessonEvidence(db, { organizationId: ORG }, [
					"decision-1",
					"correction-2",
				])
			).sources.map((s) => s.id),
		).toEqual(["correction-2"]);
	});
	it.each([
		["organization_id", "fictional-other"],
		["scope_kind", "organization"],
		["scope_id", "another-user"],
		["target_type", "another-type"],
		["target_id", "another-target"],
		["target_id", null],
		["occurred_at", "2026-10-01T00:00:00Z"],
		["event_kind", "answered"],
		["metadata", JSON.stringify({ answer: "Original answer." })],
	])(
		"does not supersede evidence when the correction differs in %s (%s)",
		async (column, value) => {
			const { db, sqlite, event } = setup();
			event(
				"original",
				"Original answer.",
				"answered",
				"2026-10-01T00:00:00Z",
				"target",
			);
			event(
				"correction",
				"Changed answer.",
				"manually_replaced",
				"2026-10-02T00:00:00Z",
				"target",
			);
			sqlite
				.prepare(
					`UPDATE learning_interaction_events SET ${column} = ? WHERE id = 'correction'`,
				)
				.run(value);
			expect(
				await decisionLessonEvidence(db, { organizationId: ORG }, ["original"]),
			).toMatchObject({
				state: "live",
				supportCount: 1,
				sources: [
					{ kind: "decision", id: "original", quote: "Original answer." },
				],
			});
		},
	);
	it("chunks more than 100 cited decisions under D1's parameter ceiling", async () => {
		const { db, event } = setup();
		const ids = Array.from({ length: 123 }, (_, i) => `event-${i}`);
		ids.forEach((id) => event(id, `Always verify ${id} before release.`));
		expect(
			(await decisionLessonEvidence(db, { organizationId: ORG }, ids))
				.supportCount,
		).toBe(123);
	});
});
