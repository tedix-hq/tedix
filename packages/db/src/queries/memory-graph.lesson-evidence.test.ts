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
const OTHER_ORG = "fictional-other";
const scope = { organizationId: ORG };
const sourceQuote = "Use batches for writes.";
const answeredAt = "2026-10-01T00:00:00Z";
const correctedAt = "2026-10-02T00:00:00Z";

function setup({
	plans,
	updates,
}: { plans?: string[]; updates?: string[] } = {}) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	for (const table of [memoryFacts, memoryEdges, learningInteractionEvents])
		sqlite.exec(schemaDdl(table));
	const db = createDbClient(
		createD1Facade(
			{
				prepare(query) {
					if (query.startsWith('update "memory_facts"')) updates?.push(query);
					plans?.push(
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
		at = answeredAt,
		target = "request",
	) =>
		sqlite
			.prepare(
				`INSERT INTO learning_interaction_events (id, organization_id, actor_type, actor_id, client_event_id, event_kind, scope_kind, scope_id, surface, target_type, target_id, metadata, occurred_at, created_at) VALUES (?, ?, 'user', 'user-orchard', ?, ?, 'personal', 'user-orchard', 'decision_capture', 'work_interaction', ?, ?, ?, ?)`,
			)
			.run(id, ORG, id, kind, target, JSON.stringify({ answer }), at, at);
	const lesson = (
		sources: Array<{ kind: string; id: string; quote: string }>,
	) =>
		fact(
			"lesson",
			sourceQuote,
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
	const factLesson = (org = ORG) => {
		fact("source", sourceQuote, {}, org);
		lesson([{ kind: "fact", id: "source", quote: sourceQuote }]);
	};
	const metadata = (id = "lesson") =>
		JSON.parse(
			String(
				sqlite.prepare("SELECT metadata FROM memory_facts WHERE id = ?").get(id)
					?.metadata,
			),
		);
	const read = () => listApprovedAgentLessons(db, scope, "learning-feed:");
	const decisions = (...ids: string[]) =>
		decisionLessonEvidence(db, scope, ids);
	return {
		db,
		sqlite,
		fact,
		event,
		lesson,
		factLesson,
		metadata,
		read,
		decisions,
	};
}

describe("lesson evidence lifecycle", () => {
	it("queues a legacy held lesson only once while continuing to withhold it", async () => {
		const updates: string[] = [];
		const { db, fact, metadata, read } = setup({ updates });
		fact(
			"lesson",
			sourceQuote,
			{
				learningFeed: {
					evidence: { state: "held", redistillRequestedAt: null },
				},
			},
			ORG,
			"learning-feed:database",
		);
		expect(await read()).toEqual([]);
		const queued = metadata();
		expect(queued.learningFeed.evidence.redistillRequestedAt).toEqual(
			expect.any(String),
		);

		expect(await read()).toEqual([]);
		await holdLessonForRedistillation(db, scope, "lesson", queued);
		expect(updates).toHaveLength(1);
	});

	it("does not hold a lesson changed since the caller read its metadata", async () => {
		const { db, fact, metadata } = setup();
		fact("lesson", sourceQuote, { revision: 2 });
		await holdLessonForRedistillation(db, scope, "lesson", {
			revision: 1,
		});
		expect(metadata()).toEqual({ revision: 2 });
	});

	it("seeks cited events and corrections by key without exceeding D1's bind limit", async () => {
		const plans: string[] = [];
		const { db, event, decisions } = setup({ plans });
		const ids = Array.from({ length: 123 }, (_, i) => `decision-${i}`);
		for (const id of ids)
			event(id, "Always verify before release.", "answered", answeredAt, id);
		const evidence = await decisions(...ids);
		expect(evidence.supportCount).toBe(ids.length);
		const eventAccesses = plans.filter((plan) =>
			/^(SEARCH|SCAN) learning_interaction_events\b/.test(plan),
		);
		expect(eventAccesses.length).toBeGreaterThan(0);
		for (const access of eventAccesses)
			expect(access).toMatch(/^SEARCH .*\(id=\?\)/);
		expect(plans).toContainEqual(
			expect.stringMatching(
				/SEARCH c\b.*target_type=\? AND target_id=\? AND occurred_at>\?/,
			),
		);

		const rows = ["lesson-a", "lesson-b"].map((id) => ({
			id,
			metadata: { learningFeed: { evidence } },
		}));
		plans.length = 0;
		expect(await filterEvidenceBackedLessons(db, scope, rows)).toEqual(rows);
		expect(plans.filter((plan) => plan.startsWith("SEARCH c "))).toHaveLength(
			1,
		);
	});

	it.each([
		["expires", "valid_to", correctedAt],
		["is archived", "archived_at", correctedAt],
		["no longer supports the quote", "content", "Use a conditional update."],
	])("withholds a lesson when its source %s", async (_, column, value) => {
		const { sqlite, factLesson, read } = setup();
		factLesson();
		sqlite
			.prepare(`UPDATE memory_facts SET ${column} = ? WHERE id = 'source'`)
			.run(value);
		expect(await read()).toEqual([]);
	});

	it.each(["contradicts", "supersedes"])(
		"checks %s edges in the source tenant only",
		async (relation) => {
			const { sqlite, fact, factLesson, read } = setup();
			factLesson();
			fact("correction", "Use a single conditional write.", {}, OTHER_ORG);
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

	it("queues a lesson citing a foreign fact without changing that fact", async () => {
		const { factLesson, metadata, read } = setup();
		factLesson(OTHER_ORG);
		expect(await read()).toEqual([]);
		expect(metadata().learningFeed).toMatchObject({
			autoConfirmed: true,
			evidence: { state: "held", redistillRequestedAt: expect.any(String) },
		});
		expect(metadata("source")).toEqual({});
	});

	it("keeps canonical quotes and counts, excluding decisions superseded by a correction", async () => {
		const { event, lesson, read, decisions } = setup();
		event("original", sourceQuote);
		const evidence = await decisions("original", "original");
		expect(evidence).toMatchObject({
			supportCount: 1,
			state: "live",
			sources: [{ id: "original", quote: sourceQuote }],
		});
		lesson(evidence.sources);
		expect(await read()).toHaveLength(1);
		event("correction", "Use a conditional update.", "edited", correctedAt);
		expect(await read()).toEqual([]);
		const revised = await decisions("original", "correction");
		expect(revised.sources.map((source) => source.id)).toEqual(["correction"]);
	});

	it.each([
		["organization_id", OTHER_ORG],
		["scope_kind", "organization"],
		["scope_id", "another-user"],
		["target_type", "another-type"],
		["target_id", "another-target"],
		["occurred_at", answeredAt],
		["event_kind", "answered"],
		["metadata", JSON.stringify({ answer: sourceQuote })],
	])(
		"keeps the original decision when the follow-up has %s = %s",
		async (column, value) => {
			const { sqlite, event, decisions } = setup();
			event("original", sourceQuote);
			event("correction", "Changed answer.", "edited", correctedAt);
			sqlite
				.prepare(
					`UPDATE learning_interaction_events SET ${column} = ? WHERE id = 'correction'`,
				)
				.run(value);
			expect((await decisions("original")).state).toBe("live");
		},
	);
});
