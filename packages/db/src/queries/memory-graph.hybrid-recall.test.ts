import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { recordMemoryEntityMention } from "./memory-entity-mentions";
import {
	proposeMemoryEntityResolution,
	reviewMemoryEntityResolutionProposal,
} from "./memory-entity-resolution";

import {
	graphRecall,
	hydrateRecall,
	recordRecallAccess,
	temporalRecall,
} from "./memory-graph/hybrid-recall";
import { memoryFacts } from "../schema-pg/tables/memory";
import { rawSources } from "./memory-graph/consolidation-sources";
import { lexicalRecall } from "./memory-graph/lexical-recall";
import { recallWindow } from "./memory-graph/recall-window";
import {
	rankByMeaning,
	readConfirmedMemoryVectors,
	saveMemoryVectors,
} from "./memory-graph/semantic-recall";
import { countLinkableSameDomainFacts } from "./fact-lifecycle";
import { listAutoLinkFacts } from "./memory-graph/auto-linking";
import {
	getActiveFacts,
	searchFacts,
	searchFactsWithVisibility,
} from "./memory-graph/fact-search";
import {
	findCurrentFactsByTopicKey,
	getFactsByIds,
} from "./memory-graph/facts";

const scope = {
	organizationId: "fictional-a",
	tediId: "tedi-a",
	now: "2026-10-18T12:00:00.000Z",
};
const liveScope = {
	organizationId: scope.organizationId,
	tediId: scope.tediId,
};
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
				| "confidence"
				| "topic_key"
				| "review_status",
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
	it("keeps a rule in use findable however many learned rules wait for approval", async () => {
		const { db, engine } = await fixture();
		await engine.exec(`
			INSERT INTO memory_facts (id, organization_id, content, fact_type, visibility, confidence, review_status, memory_scope, use_policy, topic_key, valid_from, created_at)
			SELECT 'note-' || i, 'fictional-a', 'Harbor note', 'technical', 'org', 0.8, 'confirmed', 'org', 'can_use_as_evidence', NULL, '2026-10-17', '2026-10-17'
			FROM generate_series(1, 127) AS i
			UNION ALL SELECT 'waiting-' || i, 'fictional-a', 'Harbor lantern draft', 'technical', 'org', 0.6, 'pending', 'org', 'do_not_inject_automatically', 'learning-feed:decision:' || i, '2026-10-16T12', '2026-10-16T12'
			FROM generate_series(1, 600) AS i
			UNION ALL SELECT 'in-use', 'fictional-a', 'Harbor harbor harbor lantern', 'technical', 'org', 0.5, 'confirmed', 'org', 'can_use_as_instruction', 'learning-feed:decision:a', '2026-10-16', '2026-10-16';
			ANALYZE memory_facts;
		`);
		// A common word reads the best-ranked rows, a rarer one its matches.
		expect(recallIds(await lexicalRecall(db, scope, "lantern"))).toEqual([
			"in-use",
		]);
		expect(recallIds(await lexicalRecall(db, scope, "harbor"))[0]).toBe(
			"in-use",
		);
		expect(
			recallIds(await temporalRecall(db, scope, "what happened on 2026-10-16")),
		).toEqual(["in-use"]);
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
	it.each([
		[
			"What did we decide about the harbour cutover and the old cobalt vessel?",
			"what did we about the and",
			"The harbour cutover retires the cobalt vessel",
		],
		[
			"Was haben wir zum Umbau der Werft und dem alten Kobalt entschieden?",
			"was haben wir zum der und dem",
			"Umbau der Werft: Kobalt wird ersetzt",
		],
	])(
		"searches a full sentence by its subject: %s",
		async (question, everyday, subject) => {
			const { db, engine, add } = await fixture();
			// The facts sampled for word frequency hold none of the everyday
			// words, while more other facts hold them than one search reads.
			await engine.query(
				`INSERT INTO memory_facts (id, organization_id, content, fact_type, confidence, visibility)
				 SELECT 'sampled-' || i, 'fictional-a', 'unrelated note ' || i, 'technical', 0.99, 'org'
					FROM generate_series(1, 40) i`,
			);
			await engine.query(
				`INSERT INTO memory_facts (id, organization_id, content, fact_type, confidence, visibility)
				 SELECT 'talk-' || i, 'fictional-a', $1 || ' note ' || i, 'technical', 0.5, 'org'
					FROM generate_series(1, 1200) i`,
				[everyday],
			);
			await add("subject", subject, "fictional-a", { confidence: "0.4" });
			await engine.exec("ANALYZE memory_facts");
			expect(recallIds(await lexicalRecall(db, liveScope, question))).toEqual([
				"subject",
			]);
			// A question of only everyday words is still searched.
			expect(await lexicalRecall(db, liveScope, everyday)).not.toHaveLength(0);
		},
	);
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

	it("finds team memories under newer facts the asker may not see", async () => {
		const { db, add, engine } = await fixture();
		// More newer private facts than one date read takes, in both arms.
		await engine.exec(`
			INSERT INTO memory_facts (id, organization_id, tedi_id, content, fact_type, visibility, valid_from, valid_to)
			SELECT 'private-' || i, 'fictional-a', 'other', 'Peer note', 'technical', 'private', '2026-10-18 11:00:00', '2026-10-18T23:00:00Z'
			FROM generate_series(1, 700) i
		`);
		const earlier = { valid_from: "2026-10-18 01:00:00" };
		await add("team", "Team decision", undefined, earlier);
		await add("shared", "Shared decision", undefined, {
			...earlier,
			visibility: "shared",
			tedi_id: "other",
		});
		await add("team-ending", "Team handover", undefined, {
			valid_from: "2026-09-01",
			valid_to: "2026-10-18T20:00:00Z",
		});
		await add("own", "Own note", undefined, {
			valid_from: "2026-10-18 02:00:00",
			visibility: "private",
			tedi_id: "tedi-a",
		});
		await add("foreign", "Other organization", "fictional-b", earlier);
		for (const question of ["what did we do this week", "today"]) {
			const asked = async (tediId: string | undefined) =>
				recallIds(
					await temporalRecall(db, { ...scope, tediId }, question),
				).toSorted();
			expect(await asked(undefined)).toEqual(["shared", "team", "team-ending"]);
			expect(await asked("tedi-a")).toEqual([
				"own",
				"shared",
				"team",
				"team-ending",
			]);
		}
	});

	it("returns team memories of the period beside a busy tedi's newer notes", async () => {
		const { db, add, engine } = await fixture();
		// More newer notes of the asker than one date search keeps.
		await engine.exec(`
			INSERT INTO memory_facts (id, organization_id, tedi_id, content, fact_type, visibility, valid_from)
			SELECT 'own-' || i, 'fictional-a', 'tedi-a', 'Own note', 'technical', 'private', '2026-10-18 11:00:00'
			FROM generate_series(1, 700) i
		`);
		const earlier = { valid_from: "2026-10-18 01:00:00" };
		const team = ["team-1", "team-2", "team-3"];
		for (const id of team) await add(id, "Team decision", undefined, earlier);
		await add("peer", "Peer note", undefined, {
			...earlier,
			visibility: "private",
			tedi_id: "other",
		});
		for (const question of ["what did we do this week", "today"]) {
			const found = recallIds(await temporalRecall(db, scope, question));
			expect(found).toHaveLength(40);
			// Places alternate, so the team memories are near the top.
			expect(
				found
					.slice(0, 6)
					.filter((id) => id.startsWith("team"))
					.sort(),
			).toEqual(team);
			expect(found.filter((id) => id.startsWith("own-"))).toHaveLength(37);
			expect(found).not.toContain("peer");
		}
	});

	it("seeks tenant time ranges before canonical eligibility checks", async () => {
		const { db, add, explain, reads } = await fixture();
		await add("recent", "cobalt launch");
		await add("foreign", "cobalt launch", "fictional-b");
		expect(recallIds(await temporalRecall(db, scope, "yesterday"))).toEqual([
			"recent",
		]);
		const yesterday = await explain("temporal_fact_id");
		expect(yesterday).toContain("idx_memory_facts_org_audience_time");
		expect(yesterday).not.toContain("idx_memory_facts_archived");

		await add("ending", "shipment handover", undefined, {
			valid_to: "2026-10-18T18:00:00Z",
		});
		reads.length = 0;
		expect(recallIds(await temporalRecall(db, scope, "today"))).toEqual([
			"ending",
		]);
		const today = await explain("temporal_fact_id");
		expect(today).toContain("idx_memory_facts_org_audience_until");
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
	it("puts a confirmed team memory first only when it clearly fits the question", async () => {
		const { db, engine, add } = await fixture();
		await engine.query(
			`INSERT INTO memory_facts (id, organization_id, content, fact_type, confidence, visibility, review_status)
			 SELECT 'note-' || i, 'fictional-a', 'harbour harbour vessel cobalt note ' || i, 'technical', 0.9, 'org', 'pending'
				FROM generate_series(1, 1200) i`,
		);
		const rule = "Cobalt cargo leaves the harbour on Mondays, never a vessel";
		await add("rule", rule);
		await add("one-word", "The harbour cafe closes early");
		await add("waiting", rule, undefined, { review_status: "pending" });
		await add("held", rule, undefined, {
			metadata: '{"learningFeed":{"evidence":{"state":"held"}}}',
		});
		await add("personal", rule, undefined, {
			visibility: "private",
			tedi_id: "other",
		});
		await add("foreign", rule, "fictional-b");
		await engine.exec("ANALYZE memory_facts");
		const ids = recallIds(
			await lexicalRecall(db, liveScope, "When does cobalt leave the harbour?"),
		);
		expect(ids[0]).toBe("rule");
		expect(ids.slice(1).every((id) => id.startsWith("note-"))).toBe(true);
	});
	it("compares only confirmed team memories by meaning and embeds edited text again", async () => {
		const { db, engine, add } = await fixture();
		await add("rule", "Post results on the task");
		await add("far", "The harbour cafe closes early");
		await add("waiting", "Waiting", undefined, { review_status: "pending" });
		await add("held", "Held", undefined, {
			metadata: '{"learningFeed":{"evidence":{"state":"held"}}}',
		});
		await add("own", "Private", undefined, {
			visibility: "private",
			tedi_id: "tedi-a",
		});
		await add("foreign", "Foreign", "fictional-b");
		const read = async (model = "model-a") =>
			(await readConfirmedMemoryVectors(db, liveScope, model)).sort((a, b) =>
				a.factId.localeCompare(b.factId),
			);
		const before = await read();
		expect(before.map(({ factId, vector }) => [factId, vector])).toEqual([
			["far", null],
			["rule", null],
		]);
		expect(before[1]!.text).toContain("Post results on the task");
		await saveMemoryVectors(db, "model-a", [
			{ ...before[0]!, vector: [0, 1, 0] },
			{ ...before[1]!, vector: [0.9, 0.1, 0] },
			{ factId: "deleted", contentHash: "x", vector: [1, 0, 0] },
		]);
		const ranked = rankByMeaning([2, 0, 0], await read());
		expect(recallIds(ranked)).toEqual(["rule"]);
		expect(ranked[0]!.score).toBeCloseTo(0.99, 1);
		expect((await read("model-b")).every(({ vector }) => !vector)).toBe(true);

		await engine.exec(
			"UPDATE memory_facts SET content = 'Post results in the chat' WHERE id = 'rule'",
		);
		const edited = (await read())[1]!;
		expect(edited.vector).toBeNull();
		expect(edited.text).toContain("in the chat");
		await saveMemoryVectors(db, "model-a", [{ ...edited, vector: [0, 0, 1] }]);
		expect(rankByMeaning([2, 0, 0], await read())).toEqual([]);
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
	it("leaves a rule that waits out of what agents read, whatever its use policy", async () => {
		const { db, engine, add } = await fixture();
		await engine.exec(
			"INSERT INTO memory_domains(id,organization_id,name) VALUES ('d','fictional-a','cobalt')",
		);
		const text = "cobalt shipments always leave before sunrise";
		await add("rule", text, undefined, {
			topic_key: "learning-feed:decision:cobalt",
			review_status: "pending",
		});
		await engine.exec(
			"UPDATE memory_facts SET domain_id='d', use_policy='can_use_as_instruction' WHERE id='rule'",
		);
		const org = { organizationId: scope.organizationId };
		const read = async () => [
			(await searchFacts(db, org)).length,
			(await searchFactsWithVisibility(db, org)).length,
			(await getActiveFacts(db, org)).length,
			(await getFactsByIds(db, org, ["rule"])).length,
			(await listAutoLinkFacts(db, org)).length,
			await countLinkableSameDomainFacts(db, org.organizationId, "d", text),
			(
				await findCurrentFactsByTopicKey(
					db,
					org,
					"learning-feed:decision:cobalt",
					{ withoutWaitingRules: true },
				)
			).length,
		];
		expect(await read()).toEqual([0, 0, 0, 0, 0, 0, 0]);
		await engine.exec(
			"UPDATE memory_facts SET review_status = 'confirmed' WHERE id = 'rule'",
		);
		expect(await read()).toEqual([1, 1, 1, 1, 1, 1, 1]);
	});
	it.each(["contradicts", "supersedes"])(
		"keeps an approved rule findable when a rule that waits %s it",
		async (relation) => {
			const { db, engine, add } = await fixture();
			const rule = (review: string, day: string) => ({
				topic_key: "learning-feed:written:cobalt",
				review_status: review,
				valid_from: `2026-10-${day}`,
			});
			await add("approved", "cobalt first", undefined, rule("confirmed", "01"));
			await add("newer", "cobalt second", undefined, rule("pending", "02"));
			await engine.exec(
				`INSERT INTO memory_edges(id,source_fact_id,target_fact_id,relation_type) VALUES ('c','newer','approved','${relation}')`,
			);
			const found = async () =>
				recallIds(await lexicalRecall(db, scope, "cobalt"));
			expect(await found()).toEqual(["approved"]);
			await engine.exec(
				"UPDATE memory_facts SET review_status = 'confirmed' WHERE id = 'newer'",
			);
			expect(await found()).toEqual(["newer"]);
		},
	);
	it("keeps a replaced memory out of recall after the rule that replaced it is replaced", async () => {
		const { db, engine, add } = await fixture();
		const rule = { topic_key: "learning-feed:decision:cobalt" };
		await add("old", "cobalt first");
		await add("rule", "cobalt second", undefined, {
			...rule,
			review_status: "superseded",
			valid_to: "2026-10-02",
		});
		await add("next", "cobalt third", undefined, {
			...rule,
			review_status: "confirmed",
		});
		await engine.exec(
			"INSERT INTO memory_edges(id,source_fact_id,target_fact_id,relation_type) VALUES ('a','rule','old','supersedes'),('b','next','rule','supersedes')",
		);
		const found = async () =>
			recallIds(await lexicalRecall(db, scope, "cobalt"));
		const sources = async () =>
			(
				await db
					.select({ id: memoryFacts.id })
					.from(memoryFacts)
					.where(rawSources(db, scope.organizationId))
			).map((row) => row.id);
		expect(await found()).toEqual(["next"]);
		expect(await sources()).not.toContain("old");
		// Nor does restoring it to wait for approval again.
		await engine.exec(
			`UPDATE memory_facts SET review_status = 'pending', valid_to = NULL, metadata = '{"memoryAdapterRevisions": [{"review": "approved"}, {"review": "pending"}]}' WHERE id = 'rule'`,
		);
		expect(await found()).toEqual(["next"]);
		expect(await sources()).not.toContain("old");
		// Replaced before anyone approved it, it never put "old" out of use.
		await engine.exec(
			`UPDATE memory_facts SET review_status = 'superseded', valid_to = '2026-10-02', metadata = '{"onlyWaited": true}' WHERE id = 'rule'`,
		);
		expect((await found()).toSorted()).toEqual(["next", "old"]);
		expect(await sources()).toContain("old");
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
		await add("incoming", "Inbound delivery note");
		await engine.exec(`
			DELETE FROM memory_edges WHERE id = 'hop';
			INSERT INTO memory_facts
				(id, organization_id, content, fact_type, visibility, created_at, valid_from, archived_at, valid_to, topic_key, review_status)
			SELECT 'a-inactive-' || i, 'fictional-a', 'Old note', 'technical', 'org', '2026-10-17', '2026-10-17',
				CASE WHEN i % 3 = 0 THEN '2026-10-17' END,
				CASE WHEN i % 3 = 1 THEN '2026-10-17' END,
				CASE WHEN i % 3 = 2 THEN 'learning-feed:decision:' || i END,
				CASE WHEN i % 3 = 2 THEN 'pending' ELSE 'confirmed' END
			FROM generate_series(1, 150) i;
			INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type)
			SELECT 'out-' || i, 'seed', 'a-inactive-' || i, 'related_to' FROM generate_series(1, 150) i
			UNION ALL
			SELECT 'in-' || i, 'a-inactive-' || i, 'seed', 'related_to' FROM generate_series(1, 150) i;
			INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type)
			VALUES ('incoming', 'incoming', 'seed', 'related_to'), ('hop', 'seed', 'hop', 'related_to');
		`);
		expect(
			recallIds(await graphRecall(db, scope, "Cobalt Foundry")).sort(),
		).toEqual(["hop", "incoming", "seed"]);
		expect(await graphRecall(db, scope, "Cobalt Foundry2")).toEqual([]);
		await engine.exec(
			"UPDATE memory_facts SET memory_scope='graph',use_policy='do_not_inject_automatically' WHERE id='seed'",
		);
		expect(
			recallIds(await graphRecall(db, scope, "Cobalt Foundry")).sort(),
		).toEqual(["hop", "incoming"]);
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
