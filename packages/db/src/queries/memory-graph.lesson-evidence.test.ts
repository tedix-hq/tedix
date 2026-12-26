import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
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

async function setup({
	reads,
	updates,
}: {
	reads?: { query: string; params: unknown[] }[];
	updates?: string[];
} = {}) {
	const { db, engine, close } = await createMigratedPostgres(
		(query, params) => {
			if (query.startsWith('update "memory_facts"')) updates?.push(query);
			if (/^select/i.test(query)) reads?.push({ query, params });
		},
	);
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug)
			VALUES ('fictional-orchard', 'Orchard', 'orchard'), ('fictional-other', 'Other', 'other');
	`);

	const fact = (
		id: string,
		content: string,
		metadata = {},
		org = ORG,
		topic: string | null = null,
	) =>
		engine.query(
			`INSERT INTO memory_facts (id, organization_id, content, fact_type, status, review_status, use_policy, topic_key, visibility, metadata) VALUES ($1, $2, $3, 'preference', 'active', 'confirmed', 'requires_user_confirmation', $4, 'org', $5)`,
			[id, org, content, topic, metadata],
		);
	const event = (
		id: string,
		answer: string,
		kind = "answered",
		at = answeredAt,
		target = "request",
	) =>
		engine.query(
			`INSERT INTO learning_interaction_events (id, organization_id, actor_type, actor_id, client_event_id, event_kind, scope_kind, scope_id, surface, target_type, target_id, metadata, occurred_at, created_at) VALUES ($1, $2, 'user', 'user-orchard', $3, $4, 'personal', 'user-orchard', 'decision_capture', 'work_interaction', $5, $6, $7, $8)`,
			[id, ORG, id, kind, target, { answer }, at, at],
		);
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
	const factLesson = async (org = ORG) => {
		await fact("source", sourceQuote, {}, org);
		await lesson([{ kind: "fact", id: "source", quote: sourceQuote }]);
	};
	const metadata = async (id = "lesson") =>
		(
			await engine.query<{ metadata: Record<string, JsonValue> }>(
				"SELECT metadata FROM memory_facts WHERE id = $1",
				[id],
			)
		).rows[0]!.metadata;
	const read = () => listApprovedAgentLessons(db, scope, "learning-feed:");
	const decisions = (...ids: string[]) =>
		decisionLessonEvidence(db, scope, ids);
	return {
		db,
		engine,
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
		const { db, fact, metadata, read } = await setup({ updates });
		await fact(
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
		const queued = await metadata();
		expect(queued.learningFeed).toMatchObject({
			evidence: { redistillRequestedAt: expect.any(String) },
		});

		expect(await read()).toEqual([]);
		await holdLessonForRedistillation(db, scope, "lesson", queued);
		expect(updates).toHaveLength(1);
	});

	it("does not hold a lesson changed since the caller read its metadata", async () => {
		const { db, fact, metadata } = await setup();
		await fact("lesson", sourceQuote, { revision: 2 });
		await holdLessonForRedistillation(db, scope, "lesson", {
			revision: 1,
		});
		expect(await metadata()).toEqual({ revision: 2 });
	});

	it("seeks cited events and corrections by key with bounded parameters", async () => {
		const reads: { query: string; params: unknown[] }[] = [];
		const { db, engine, event, decisions } = await setup({ reads });
		await engine.exec("SET enable_seqscan = off");
		const ids = Array.from({ length: 123 }, (_, i) => `decision-${i}`);
		for (const id of ids)
			await event(
				id,
				"Always verify before release.",
				"answered",
				answeredAt,
				id,
			);
		await engine.exec(`
			INSERT INTO learning_interaction_events
				(id, organization_id, actor_type, actor_id, client_event_id, event_kind,
				 scope_kind, scope_id, surface, target_type, target_id, metadata, occurred_at, created_at)
			SELECT 'unrelated-' || i, 'fictional-orchard', 'user', 'user-orchard', 'unrelated-' || i,
				'edited', 'personal', 'user-orchard', 'decision_capture', 'work_interaction',
				'unrelated-' || i, '{"answer":"Unrelated decision"}'::jsonb,
				'2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z'
			FROM generate_series(1, 1500) AS i;
			ANALYZE learning_interaction_events;
		`);
		const evidence = await decisions(...ids);
		expect(evidence.supportCount).toBe(ids.length);
		expect(
			Math.max(...reads.map(({ params }) => params.length)),
		).toBeLessThanOrEqual(100);
		const plans = await Promise.all(
			reads.map(({ query, params }) =>
				engine.query<{ "QUERY PLAN": string }>(`EXPLAIN ${query}`, params),
			),
		);
		const details = plans
			.flatMap(({ rows }) => rows.map((row) => row["QUERY PLAN"]))
			.join("\n");
		expect(details).toMatch(/Index Cond:.*\bid = ANY/);
		expect(details).toMatch(/Index Cond:.*target_id.*occurred_at/);
		expect(details).not.toMatch(/Seq Scan on learning_interaction_events/);

		const rows = ["lesson-a", "lesson-b"].map((id) => ({
			id,
			metadata: { learningFeed: { evidence } },
		}));
		reads.length = 0;
		expect(await filterEvidenceBackedLessons(db, scope, rows)).toEqual(rows);
		expect(
			reads.filter(({ query }) => /(?:as|events) c\b/i.test(query)),
		).toHaveLength(1);
	});

	it.each([
		["expires", "valid_to", correctedAt],
		["is archived", "archived_at", correctedAt],
		["no longer supports the quote", "content", "Use a conditional update."],
	])("withholds a lesson when its source %s", async (_, column, value) => {
		const { engine, factLesson, read } = await setup();
		await factLesson();
		await engine.query(
			`UPDATE memory_facts SET ${column} = $1 WHERE id = 'source'`,
			[value],
		);
		expect(await read()).toEqual([]);
	});

	it("withholds a lesson whose source is a rule waiting for approval", async () => {
		const { engine, factLesson, read } = await setup();
		await factLesson();
		await engine.exec(
			"UPDATE memory_facts SET topic_key = 'learning-feed:source', use_policy = 'do_not_inject_automatically' WHERE id = 'source'",
		);
		expect((await read()).map((row) => row.id)).toEqual(["lesson"]);
		await engine.exec(
			"UPDATE memory_facts SET review_status = 'pending' WHERE id = 'source'",
		);
		expect(await read()).toEqual([]);
	});

	it("withholds a lesson citing what a rule replaced, also while that rule waits again", async () => {
		const { engine, fact, factLesson, read } = await setup();
		await factLesson();
		await fact("rule", "Use a conditional write.", {}, ORG, "learning-feed:x");
		await engine.exec(`
			INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type, strength)
				VALUES ('edge', 'rule', 'source', 'supersedes', 1);
			UPDATE memory_facts SET review_status = 'pending' WHERE id = 'rule';
		`);
		const ids = async () => (await read()).map((row) => row.id);
		expect(await ids()).toEqual(["lesson"]);
		await engine.exec(
			`UPDATE memory_facts SET metadata = '{"memoryAdapterRevisions": [{"review": "approved"}]}' WHERE id = 'rule'`,
		);
		expect(await ids()).toEqual([]);
	});

	it.each(["contradicts", "supersedes"])(
		"checks %s edges in the source tenant only",
		async (relation) => {
			const { engine, fact, factLesson, read } = await setup();
			await factLesson();
			await fact(
				"correction",
				"Use a single conditional write.",
				{},
				OTHER_ORG,
			);
			await engine.exec(
				"ALTER TABLE memory_edges DISABLE TRIGGER memory_edges_same_org_insert",
			);
			await engine.query(
				"INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type, strength) VALUES ('edge', 'correction', 'source', $1, 1)",
				[relation],
			);
			await engine.exec(
				"ALTER TABLE memory_edges ENABLE TRIGGER memory_edges_same_org_insert",
			);
			expect(await read()).toHaveLength(1);
			await fact("local-correction", "Use a single conditional write.");
			await engine.query(
				"INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type, strength) VALUES ('local-edge', 'local-correction', 'source', $1, 1)",
				[relation],
			);
			expect(await read()).toEqual([]);
		},
	);

	it("queues a lesson citing a foreign fact without changing that fact", async () => {
		const { factLesson, metadata, read } = await setup();
		await factLesson(OTHER_ORG);
		expect(await read()).toEqual([]);
		expect((await metadata()).learningFeed).toMatchObject({
			autoConfirmed: true,
			evidence: { state: "held", redistillRequestedAt: expect.any(String) },
		});
		expect(await metadata("source")).toEqual({});
	});

	it("keeps canonical quotes and counts, excluding decisions superseded by a correction", async () => {
		const { event, lesson, read, decisions } = await setup();
		await event("original", sourceQuote);
		const evidence = await decisions("original", "original");
		expect(evidence).toMatchObject({
			supportCount: 1,
			state: "live",
			sources: [{ id: "original", quote: sourceQuote }],
		});
		await lesson(evidence.sources);
		expect(await read()).toHaveLength(1);
		await event(
			"correction",
			"Use a conditional update.",
			"edited",
			correctedAt,
		);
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
		["metadata", { answer: sourceQuote }],
	])(
		"keeps the original decision when the follow-up has %s = %s",
		async (column, value) => {
			const { engine, event, decisions } = await setup();
			await event("original", sourceQuote);
			await event("correction", "Changed answer.", "edited", correctedAt);
			await engine.query(
				`UPDATE learning_interaction_events SET ${column} = $1 WHERE id = 'correction'`,
				[value],
			);
			expect((await decisions("original")).state).toBe("live");
		},
	);
});
