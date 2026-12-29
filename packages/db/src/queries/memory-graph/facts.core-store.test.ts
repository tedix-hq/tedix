import { eq } from "drizzle-orm";
import {
	memoryEdges,
	memoryEntityResolutions,
} from "../../schema-pg/tables/memory";
import { tedis } from "../../schema-pg/tables/tedis";
import { osWorkspaces } from "../../schema-pg/tables/workspaces";
import { consolidateMemory } from "./consolidation";
import { readConsolidation } from "./consolidation-format";
import { getEdgesForFacts, getRelatedFactsForFacts } from "./edges";
import {
	archiveLowConfidence,
	decayConfidence,
	expireProbation,
	invalidateFact,
	promoteFromProbation,
	resetCollapsedConfidence,
} from "./fact-lifecycle";
import {
	graphRecall,
	hydrateRecall,
	recordRecallAccess,
	temporalRecall,
} from "./hybrid-recall";
import { lexicalRecall } from "./lexical-recall";
import { OrganizationMemoryAdapter } from "./memory-adapter";
import { listMemoryObservations } from "./observations";

import { type NewMemoryFact } from "../../schema/memory-facts";

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { createMemoryEntity } from "../memory-entities";
import { recordMemoryEntityMention } from "../memory-entity-mentions";
import {
	proposeMemoryEntityResolution,
	reviewMemoryEntityResolutionProposal,
} from "../memory-entity-resolution";
import { setAgentLessonTriggers } from "./agent-lesson-triggers";
import { listApprovedAgentLessons } from "./agent-lessons";
import { createAutoLinkEdge, listAutoLinkFacts } from "./auto-linking";
import { findCitationDependents } from "./fact-citations";
import {
	countActiveFactsUpTo,
	getActiveFacts,
	listPrivateFactsOfTedis,
	searchFactsWithVisibility,
} from "./fact-search";
import { listCorrectedAgentLessons } from "./learning-feed-lessons";
import { insertSessionFeedbackLesson } from "./session-feedback";

import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vite-plus/test";
import type { DbClient } from "../../client";
import { createMigratedPostgres } from "../../test/test-postgres";
import { browseMemory } from "./browse";
import {
	createCuriosityItem,
	listCuriosityQueue,
	updateCuriosityStatus,
} from "./curiosity";
import { getOrCreateDomain, listDomains } from "./domains";
import {
	getExpertise,
	noteFactLearned,
	recalculateExpertise,
} from "./expertise";
import {
	createFact,
	createFacts,
	findCurrentFactsByTopicKey,
	findFactBySourceHash,
	getFactById,
	getFactsByIds,
	recordFactAccess,
	recordFactUsage,
	recordFactVerification,
	replaceUnreviewedFacts,
	updateFact,
} from "./facts";
import { getGapStats, listGaps } from "./gaps";
import { getMemoryHealthExtended } from "./health";
import {
	createOptimizationSignal,
	findOpenOptimizationSignal,
	getCompiledPatterns,
	listOptimizationSignals,
	updateSignalStatus,
} from "./optimization-signals";
import { getRule, listRuleMiningGuards, listRules } from "./rules";
import { getMemoryGraphStats } from "./stats";

type FactInput = Pick<NewMemoryFact, "id"> & Partial<NewMemoryFact>;
const org = { organizationId: "org" };
const other = { organizationId: "other" };
const old = "2024-01-01T00:00:00.000Z";
const instruction = {
	reviewStatus: "confirmed",
	usePolicy: "can_use_as_instruction",
} as const;
const idsOf = (rows: { id: string }[]) => rows.map((r) => r.id);
describe("Postgres facts", () => {
	let db: DbClient;
	let close: () => void | Promise<void>;
	let pgEngine: Awaited<ReturnType<typeof createMigratedPostgres>>["engine"];
	const factRow = (fact: FactInput, scope = org) => ({
		...scope,
		content: fact.id,
		factType: "technical" as const,
		...fact,
	});
	const addFact = (fact: FactInput) => createFact(db, factRow(fact));
	const factOf = (scope: { organizationId: string }, id: string) =>
		getFactById(db, scope, id);
	const addBulk = async (facts: FactInput[], scope = org) => {
		const rows = facts.map((fact) =>
			factRow(
				{ confidence: 0.9, visibility: "org", validFrom: null, ...fact },
				scope,
			),
		);
		for (let i = 0; i < rows.length; i += 20)
			await createFacts(db, scope, rows.slice(i, i + 20));
	};
	beforeAll(async () => {
		const parents =
			"INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'),('other','Other','other'),('citations','Citations','citations'),('ports','Ports','ports'),('decay','Decay','decay'),('gap-severity','Gap severity','gap-severity')";
		const fixture = await createMigratedPostgres();
		close = fixture.close;
		pgEngine = fixture.engine;
		{
			db = fixture.db;
			await fixture.engine.exec(parents);
		}
		await db.insert(tedis).values({
			runtimeProfileId: "fixture-runtime",
			id: "tedi",
			...org,
			name: "Tedi",
			slug: "tedi",
		});
	}, 120_000); // Postgres migration passed 30 s at host load 60 (17 Dec 2026).
	afterAll(async () => {
		await close?.();
	});
	it("keeps adapter revisions and consolidation history", async () => {
		const scope = { organizationId: "ports" };
		const memory = new OrganizationMemoryAdapter(db, scope);
		const write = {
			key: "adapter-port",
			provenance: {
				actor: { id: "fixture", kind: "agent" as const },
				source: { surface: "fixture" },
			},
		};
		await memory.write({ ...write, value: "original", review: "approved" });
		await memory.write({ ...write, value: "updated" });
		expect((await memory.history("adapter-port")).map((r) => r.value)).toEqual([
			"original",
			"updated",
		]);
		await addBulk(
			["source-a", "source-b"].map((id) => ({
				id,
				topicKey: "port-topic",
				memoryScope: "org",
			})),
			scope,
		);
		await consolidateMemory(db, scope, { topicKey: "port-topic" });
		const observationIds = idsOf(
			await listMemoryObservations(db, scope),
		).sort();
		expect(observationIds).toHaveLength(2);
		for (const id of ["source-a", "source-b"])
			expect((await findCitationDependents(db, scope, [id])).sort()).toEqual(
				observationIds,
			);

		let reserved = 0;
		const recorded: string[] = [];
		const recordChange = Object.assign(
			async (fact: { id: string }) => void recorded.push(fact.id),
			{ reserve: async (_org: string, n: number) => ((reserved += n), n) },
		);
		await invalidateFact(db, scope, "source-a", "withdrawn", recordChange);
		const firstValidTo = (await factOf(scope, "source-a"))?.validTo;
		await new Promise((resolve) => setTimeout(resolve, 5));
		await invalidateFact(db, scope, "source-a", "again", recordChange);
		await invalidateFact(db, scope, "missing", "gone", recordChange);
		expect({ reserved, recorded }).toEqual({
			reserved: 1,
			recorded: ["source-a"],
		});
		expect((await factOf(scope, "source-a"))?.validTo).toBe(firstValidTo);
		expect(
			(await listMemoryObservations(db, scope, { includeHistory: true })).some(
				(r) => readConsolidation(r)?.isHistory,
			),
		).toBe(true);
		expect(await factOf(scope, "source-a")).toMatchObject({
			validTo: expect.any(String),
			metadata: { invalidationReason: "withdrawn" },
		});
	});

	it("promotes accessed probation facts and archives expired or low-confidence facts", async () => {
		const scope = { organizationId: "ports" };
		await addBulk(
			["accessed", "unread"].map((id) => ({
				id,
				status: "probation",
				confidence: 0.05,
				createdAt: old,
				updatedAt: old,
			})),
			scope,
		);
		await recordFactAccess(db, scope, "accessed");
		await promoteFromProbation(db, scope);
		await resetCollapsedConfidence(db, scope, 0.8, ["accessed"]);
		await expireProbation(db, scope);
		expect(await factOf(scope, "accessed")).toMatchObject({
			status: "active",
			confidence: 0.8,
			archivedAt: null,
		});
		expect((await factOf(scope, "unread"))?.archivedAt).toEqual(
			expect.any(String),
		);
		await archiveLowConfidence(db, scope, 0.9, { factIds: ["accessed"] });
		expect((await factOf(scope, "accessed"))?.archivedAt).toEqual(
			expect.any(String),
		);
	});

	it("decays a whole organization in bounded chunks", async () => {
		const scope = { organizationId: "decay" };
		const ids = ["d1", "d2", "d3", "d4", "d5"];
		await addBulk(
			ids.map((id) => ({
				id,
				createdAt: old,
				updatedAt: old,
				confidence: 0.8,
			})),
			scope,
		);
		const decay = (options: { budgetMs?: number }) =>
			decayConfidence(db, scope, 0.99, 0.1, { chunkRows: 2, ...options });
		// An exhausted budget stops after one chunk instead of one
		// org-wide UPDATE; the next run continues with the rest.
		expect(await decay({ budgetMs: 0 })).toBe(2);
		expect(await decay({})).toBe(3);
		for (const id of ids)
			expect((await factOf(scope, id))?.confidence).toBeLessThan(0.8);
		// Decayed rows carry today's updated_at, so a repeat run is a no-op.
		expect(await decay({})).toBe(0);
	});

	it("recalls current facts across lexical, graph and date paths without exposing held or foreign rows", async () => {
		const scope = {
			...org,
			now: "2026-11-26T12:00:00.000Z",
			factTypes: ["technical"],
		};
		const recallRows: FactInput[] = [
			{ id: "recall-old", createdAt: "2026-11-24T01:00:00.000Z" },
			{ id: "recall-current", createdAt: "2026-11-26T01:00:00.000Z" },
			{
				id: "recall-held",
				metadata: { learningFeed: { evidence: { state: "held" } } },
			},
			{ id: "recall-private", visibility: "private", tediId: "tedi" },
			{
				id: "recall-expired",
				metadata: { expiresAt: "2026-11-25T00:00:00Z" },
			},
			{ id: "recall-malformed", metadata: { expiresAt: "invalid" } },
			{
				id: "recall-ending",
				content: "Mars station approach",
				confidence: 0.5,
				validFrom: "2026-11-20T00:00:00.000Z",
				validTo: "2026-11-27T01:00:00+07:00",
				createdAt: "2026-11-20T00:00:00.000Z",
			},
			{
				id: "recall-inbound",
				content: "Station departure",
				confidence: 0.4,
				createdAt: "2026-11-23T00:00:00.000Z",
			},
		];
		await addBulk(
			recallRows.map((row) => ({ content: `Neptune ${row.id}`, ...row })),
		);
		await addBulk(
			[{ id: "recall-foreign", content: "Neptune foreign" }],
			other,
		);
		await db.insert(memoryEdges).values([
			{
				id: "recall-replacement",
				sourceFactId: "recall-current",
				targetFactId: "recall-old",
				relationType: "supersedes",
			},
			{
				id: "recall-outbound-edge",
				sourceFactId: "recall-current",
				targetFactId: "recall-ending",
				relationType: "related_to",
			},
			{
				id: "recall-inbound-edge",
				sourceFactId: "recall-inbound",
				targetFactId: "recall-current",
				relationType: "related_to",
			},
		]);
		const entityTables = undefined;
		const linkedAt = "2026-11-26T00:00:00.000Z";
		await createMemoryEntity(
			db,
			{
				id: "recall-entity",
				...org,
				entityType: "concept",
				displayName: "Ocean",
				now: linkedAt,
			},
			entityTables,
		);
		await recordMemoryEntityMention(
			db,
			{
				id: "recall-mention",
				...org,
				occurrenceKey: "recall-mention",
				sourceFactId: "recall-current",
				surfaceForm: "Ocean",
				proposedType: "concept",
				extractor: "fixture",
				extractorVersion: "1",
				confidence: 0.9,
				createdAt: linkedAt,
			},
			entityTables,
		);
		await proposeMemoryEntityResolution(
			db,
			{
				id: "recall-decision",
				...org,
				clientProposalKey: "recall-decision",
				mentionId: "recall-mention",
				targetEntityId: "recall-entity",
				confidence: 0.9,
				rationale: "fixture",
				proposedBy: { type: "system", id: "fixture" },
				proposedAt: linkedAt,
			},
			entityTables,
		);
		await reviewMemoryEntityResolutionProposal(
			db,
			{
				...org,
				decisionId: "recall-decision",
				expectedDecisionVersion: 0,
				outcome: "accept",
				reviewer: { type: "system", id: "reviewer" },
				reviewRationale: "fixture",
				resolutionId: "recall-resolution",
				reviewedAt: linkedAt,
			},
			entityTables,
		);
		const resolutions = memoryEntityResolutions;
		await expect(
			db.delete(resolutions).where(eq(resolutions.id, "recall-resolution")),
		).rejects.toThrow();

		const recallIds = (rows: { factId: string }[]) =>
			rows.map((r) => r.factId).filter((id) => id.startsWith("recall-"));
		expect(recallIds(await lexicalRecall(db, scope, "Neptune", 450))).toEqual([
			"recall-current",
		]);
		expect(recallIds(await lexicalRecall(db, scope, "Ocean"))).toEqual([
			"recall-current",
		]);
		{
			// A fact hit by both arms keeps its name boost and appears once.
			const mixed = await lexicalRecall(db, scope, "Ocean Neptune", 450);
			expect(recallIds(mixed)).toEqual(["recall-current"]);
			const content = await lexicalRecall(db, scope, "Neptune");
			const score = (rows: typeof mixed) =>
				rows.find((row) => row.factId === "recall-current")!.score;
			expect(score(mixed)).toBeGreaterThan(score(content));
		}
		expect(
			recallIds(await graphRecall(db, scope, "storms near the Ocean today")),
		).toEqual(["recall-current", "recall-ending", "recall-inbound"]);
		// recall-ending qualifies only through the valid_to arm: its validity
		// ends inside the window while it is still live at now.
		expect(recallIds(await temporalRecall(db, scope, "2026-11-26"))).toEqual([
			"recall-current",
			"recall-ending",
		]);
		const hydrated = await hydrateRecall(db, scope, [
			"recall-current",
			"recall-old",
			"recall-foreign",
			"recall-held",
			"recall-private",
		]);
		expect(hydrated).toMatchObject([
			{
				id: "recall-current",
				replacesFactIds: ["recall-old"],
				metadata: null,
			},
		]);
		const owner = { ...scope, tediId: "tedi" };
		expect(idsOf(await hydrateRecall(db, owner, ["recall-private"]))).toEqual([
			"recall-private",
		]);
		// A budget runs each arm in a statement_timeout batch on Postgres;
		// rows must map exactly as the plain statement's do.
		for (const read of [
			(budget?: number) => graphRecall(db, scope, "ocean", budget),
			(budget?: number) => temporalRecall(db, scope, "2026-11-26", budget),
			(budget?: number) => hydrateRecall(db, scope, ["recall-current"], budget),
		])
			expect(await read(5_000)).toEqual(await read());
		vi.useFakeTimers({ toFake: ["Date"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const firstAccess = "2026-11-26T12:00:00.000Z";
		vi.setSystemTime(new Date(firstAccess));
		await recordRecallAccess(db, scope, [
			"recall-current",
			"recall-current",
			"recall-foreign",
		]);
		vi.setSystemTime(new Date("2026-11-26T12:04:59.999Z"));
		await recordRecallAccess(db, scope, ["recall-current"]);
		expect(await factOf(scope, "recall-current")).toMatchObject({
			accessCount: 1,
			lastAccessedAt: firstAccess,
		});
		const nextAccess = "2026-11-26T12:05:00.000Z";
		vi.setSystemTime(new Date(nextAccess));
		await recordRecallAccess(db, scope, ["recall-current"]);
		expect(await factOf(scope, "recall-current")).toMatchObject({
			accessCount: 2,
			lastAccessedAt: nextAccess,
		});
		expect((await factOf(other, "recall-foreign"))?.accessCount).toBe(0);
	});
	it("bounds live lexical recall to the best candidates past common terms and archived matches", async () => {
		await addBulk([
			...Array.from({ length: 450 }, (_, i) => ({
				id: `meridian-noise-${i}`,
				content: `meridian routine filler ${i}`,
			})),
			...Array.from({ length: 450 }, (_, i) => ({
				id: `lantern-archived-${i}`,
				content: `lantern lantern lantern retired note ${i}`,
				archivedAt: "2026-01-01T00:00:00.000Z",
			})),
			{
				id: "meridian-target",
				content: "meridian routine cobaltlaunch checklist",
			},
			{
				id: "meridian-archived",
				content: "meridian retiredzzz",
				archivedAt: "2026-01-01T00:00:00.000Z",
			},
			{ id: "lantern-live", content: "lantern checklist" },
		]);
		const recalled = async (query: string, budgetMs?: number) =>
			(await lexicalRecall(db, org, query, budgetMs)).map((r) => r.factId);
		// Both stores drop the corpus-wide "meridian" term.
		expect(await recalled("meridian cobaltlaunch", 450)).toEqual([
			"meridian-target",
		]);
		// A word no eligible fact holds must not become the only term searched
		// and empty the search. The API's budgeted Postgres path took 13-17 s at
		// host load 40-60 (17 Dec 2026); an expired budget returns [].
		for (const query of ["meridian quasarzzz", "meridian retiredzzz"])
			expect((await recalled(query, 60_000)).length).toBeGreaterThan(0);
		// 450 archived "lantern" facts outrank the one eligible match.
		expect(await recalled("lantern")).toEqual(["lantern-live"]);
	}, 180_000);
	it("keeps exact lexical ranking during and after vector backfill", async () => {
		const engine = pgEngine!;
		await engine.exec(`INSERT INTO organizations (id, name, slug) VALUES ('vector-parity', 'Vector parity', 'vector-parity');
				ALTER TABLE memory_facts DISABLE TRIGGER memory_facts_set_recall_vector;
				INSERT INTO memory_facts (id, organization_id, summary, content, fact_type, visibility, valid_from)
				VALUES ('vector-summary', 'vector-parity', 'Copper', 'meridian notes', 'technical', 'org', NULL),
					('vector-content', 'vector-parity', NULL, 'meridian copper copper', 'technical', 'org', NULL),
					('vector-other', 'vector-parity', NULL, 'meridian cargo', 'technical', 'org', NULL),
					('vector-private', 'vector-parity', NULL, 'meridian copper cargo', 'technical', 'private', NULL),
					('vector-foreign', 'other', NULL, 'meridian copper cargo', 'technical', 'org', NULL);
				ALTER TABLE memory_facts ENABLE TRIGGER memory_facts_set_recall_vector`);
		const scope = { organizationId: "vector-parity" };
		const search = () =>
			Promise.all([
				lexicalRecall(db, scope, "cargo"),
				lexicalRecall(db, scope, "meridian copper"),
				lexicalRecall(
					db,
					{ ...scope, now: "2026-11-29T20:00:00.000Z" },
					"copper",
				),
			]);
		const fallback = await search();
		expect(
			fallback.map((matches) => matches.map(({ factId }) => factId)),
		).toEqual([
			["vector-other"],
			["vector-content", "vector-summary", "vector-other"],
			["vector-content", "vector-summary"],
		]);
		await engine.exec(
			"UPDATE memory_facts SET recall_vector = NULL WHERE id = 'vector-content'",
		);
		expect(await search()).toEqual(fallback);
		await engine.exec(
			"UPDATE memory_facts SET recall_vector = NULL WHERE organization_id = 'vector-parity' AND recall_vector IS NULL",
		);
		expect(await search()).toEqual(fallback);
	});
	it("publishes the same words or topic once, except over facts it read or that wait", async () => {
		const once = (
			id: string,
			reviewStatus: "confirmed" | "pending",
			replaced: { id: string; reviewStatus: string | null }[] = [],
			scope = org,
			// By default a topic of its own, so only the words can match.
			{ content = "Once.", topicKey = id, seen = [] as string[] } = {},
		) =>
			replaceUnreviewedFacts(
				db,
				scope,
				{
					...factRow({ id, reviewStatus, content }, scope),
					sourceHash: content,
					topicKey,
				},
				replaced,
				seen,
				null,
				`replaced by ${id}`,
			);
		expect(await once("once-0", "pending")).toMatchObject({ id: "once-0" });
		expect(await once("once-1", "confirmed")).toMatchObject({ id: "once-1" });
		expect(await once("once-2", "confirmed")).toBeNull();
		expect(await once("once-2", "pending")).toBeNull();
		expect(await once("once-other", "confirmed", [], other)).toMatchObject(
			other,
		);
		const first = { id: "once-1", reviewStatus: "confirmed" };
		expect(await once("once-3", "confirmed", [first])).toMatchObject({
			id: "once-3",
		});
		// Other words for a topic that got a fact its caller has not read.
		const reworded = (
			id: string,
			reviewStatus: "confirmed" | "pending",
			seen: string[] = [],
		) =>
			once(id, reviewStatus, [], org, { content: id, topicKey: "again", seen });
		expect(await reworded("again-0", "pending")).not.toBeNull();
		expect(await reworded("again-1", "pending")).toBeNull();
		expect(await reworded("again-1", "confirmed")).not.toBeNull();
		expect(await reworded("again-2", "confirmed", ["again-0"])).toBeNull();
		expect(await reworded("again-2", "confirmed", ["again-1"])).not.toBeNull();
	});
	it("preserves tenant isolation, JSON rows and bounded confidence updates for large ID sets", async () => {
		await addFact({ id: "foreign", ...other, confidence: 0.7 });
		await addBulk(
			Array.from({ length: 12 }, (_, i) => ({
				id: `f${i}`,
				confidence: i === 0 ? 0.99 : 0.5,
				topicKey: "topic",
				sourceHash: "hash",
				metadata: { example: ["json", i] },
			})),
		);
		expect(await factOf(org, "foreign")).toBeUndefined();
		expect(await findCurrentFactsByTopicKey(db, org, "topic")).toHaveLength(12);
		expect((await findFactBySourceHash(db, org, "hash"))?.confidence).toBe(0.5);
		const ids = [...Array.from({ length: 120 }, (_, i) => `f${i}`), "foreign"];
		expect(await getFactsByIds(db, org, ids)).toHaveLength(12);
		await recordFactUsage(db, org, [...ids, "f0", "f1"], "used");
		expect(await factOf(org, "f1")).toMatchObject({
			usageCount: 2,
			metadata: { example: ["json", 1] },
		});
		expect((await factOf(org, "f0"))?.confidence).toBe(1);
		await updateFact(db, org, "f1", { confidence: 0.11 });
		await recordFactUsage(db, org, ["f1", "foreign"], "wrong");
		expect((await factOf(org, "f1"))?.confidence).toBe(0.1);
		await recordFactVerification(db, org, "f1", 20);
		expect(await factOf(org, "f1")).toMatchObject({
			confidence: 1,
			lastVerifiedAt: expect.any(String),
		});
		expect((await factOf(other, "foreign"))?.confidence).toBe(0.7);
		await expect(
			updateFact(db, org, "f1", { organizationId: "other" }),
		).rejects.toThrow("organization cannot change");
	});
	it("keeps rule ownership, JSON history and literal search filters across both stores", async () => {
		// Byte ordering would mask locale-sensitive prefix ranges.
		await pgEngine?.exec(
			`ALTER TABLE memory_facts ALTER COLUMN topic_key TYPE text COLLATE "und-x-icu"`,
		);
		for (const [id, owner] of [
			["rule-river", "river"],
			["rule-peer", "peer"],
		] as const)
			await addFact({
				id,
				content: "Rule 100%",
				factType: "procedural",
				topicKey: `learning-feed:${id}`,
				visibility: "private",
				...instruction,
				metadata: {
					learningFeed: { ownerUserId: owner },
					managedRule: { source: "manual" },
				},
			});
		await addFact({
			id: "rule-org",
			factType: "preference",
			topicKey: "learning-feed:written:rule-org",
			visibility: "org",
			...instruction,
			metadata: {
				learningFeed: { authored: true },
				managedRule: { origin: "written" },
			},
		});
		expect((await getRule(db, org, "river", "rule-river"))?.id).toBe(
			"rule-river",
		);
		expect(await getRule(db, org, "river", "rule-peer")).toBeNull();
		const page = { limit: 20, offset: 0 };
		expect(
			idsOf(
				await listRules(db, org, "river", { ...page, state: "active" }),
			).sort(),
		).toEqual(["rule-org", "rule-river"]);
		const approved = await listApprovedAgentLessons(db, org, "learning-feed:", {
			viewerUserId: "river",
		});
		expect(idsOf(approved).sort()).toEqual(["rule-org", "rule-river"]);
		const rule = approved.find((r) => r.id === "rule-river")!;
		const setTriggers = (keyword: string) =>
			setAgentLessonTriggers(
				db,
				org,
				rule,
				{ keywords: [keyword] },
				{
					actor: { id: "river", kind: "user", ...org },
					source: { surface: "rules" },
				},
			);
		expect(await setTriggers("database")).toBe(true);
		expect(await setTriggers("stale")).toBe(false);
		expect(idsOf(await listRuleMiningGuards(db, org, null))).toEqual([
			"rule-org",
		]);
		for (const [id, history] of [
			["observation", false],
			["history", true],
		] as const)
			await addFact({
				id,
				content: "100% observed",
				visibility: "org",
				source: "consolidation://observation",
				metadata: { consolidation: { isHistory: history } },
			});
		const observations = async (search: string) =>
			idsOf(
				(
					await browseMemory(db, {
						...org,
						...page,
						view: "observations",
						search,
						orderBy: "updated",
					})
				).facts,
			);
		expect(await observations("100%")).toEqual(["observation"]);
		expect(await observations("100_")).toEqual([]);
	});

	it("round-trips domain expertise and queue mutations without crossing organizations", async () => {
		const domain = await getOrCreateDomain(db, org, "Testing");
		expect(await listDomains(db, other)).toEqual([]);
		await addFact({
			id: "expertise-fact",
			tediId: "tedi",
			domainId: domain.id,
			content: "Learned",
			confidence: 0.8,
			usageCount: 2,
			accessCount: 1,
		});
		await recalculateExpertise(db, org, "tedi", domain.id);
		await noteFactLearned(db, org, "tedi", domain.id, 0.6);
		expect(await getExpertise(db, org, "tedi")).toMatchObject([
			{ factCount: 2, avgConfidence: 0.7 },
		]);
		const queue = { ...org, tediId: "tedi", domain: "testing" };
		const item = await createCuriosityItem(db, {
			id: "curiosity",
			...queue,
			topic: "What next?",
			reason: "A gap was found",
			source: "gap_detection",
		});
		await updateCuriosityStatus(db, other, item.id, "completed");
		expect((await listCuriosityQueue(db, org))[0]?.status).toBe("queued");
		await updateCuriosityStatus(db, org, item.id, "completed", {
			factsLearned: 2,
		});
		const [done] = await listCuriosityQueue(db, org, { status: "completed" });
		expect(done?.factsLearned).toBe(2);
		const signalKey = { ...queue, type: "compiled_pattern" as const };
		const evidence = ["fact:expertise-fact"];
		const signal = await createOptimizationSignal(db, {
			id: "signal",
			...signalKey,
			source: "atlas_compilation",
			evidence,
			suggestedAction: "Check the result",
		});
		const open = await findOpenOptimizationSignal(db, {
			...signalKey,
			evidenceIncludes: evidence,
		});
		expect(open?.id).toBe(signal.id);
		expect(await getCompiledPatterns(db, org, "tedi")).toEqual([
			"Check the result",
		]);
		await updateSignalStatus(db, other, "signal", "dismissed");
		expect((await listOptimizationSignals(db, org))[0]?.status).toBe(
			"detected",
		);
		await updateSignalStatus(db, org, "signal", "completed");
		expect(await getCompiledPatterns(db, org, "tedi")).toEqual([]);
		await addFact({ id: "gap", domainId: domain.id, factType: "gap" });
		expect(await getMemoryGraphStats(db, org)).toMatchObject({
			factsByType: { gap: 1 },
		});
		expect(await getMemoryHealthExtended(db, org)).toMatchObject({
			totalGaps: 1,
			curiosityQueue: { completedTotal: 1 },
		});
	});
	it("filters before paging and counts all active gaps by severity", async () => {
		const scope = { organizationId: "gap-severity" };
		const domain = await getOrCreateDomain(db, scope, "Severity");
		const gap = {
			...scope,
			domainId: domain.id,
			factType: "gap",
			visibility: "org",
		} as const;
		await addBulk(
			Array.from({ length: 60 }, (_, i) => ({
				id: `minor-${i}`,
				...gap,
				metadata: { severity: "minor" },
			})),
			scope,
		);
		await addFact({
			id: "critical-low-rank",
			...gap,
			confidence: 0.1,
			metadata: { severity: "critical" },
		});
		await addFact({ id: "gap-without-severity", ...gap });
		const critical = await listGaps(db, scope, { severity: "critical" });
		expect(idsOf(critical)).toEqual(["critical-low-rank"]);
		expect(await getGapStats(db, scope)).toMatchObject({
			totalGaps: 62,
			resolvedGaps: 0,
			byDomain: { Severity: 62 },
			bySeverity: { minor: 60, critical: 1, unknown: 1 },
		});
	});
	it("rechecks auto-link writes and fences wide edge reads by tenant", async () => {
		const domain = await getOrCreateDomain(db, org, "Links");
		await addBulk(
			["link-a", "link-b", "link-private"].map((id) => ({
				id,
				domainId: domain.id,
				visibility: id === "link-private" ? "private" : "org",
				reviewStatus: "confirmed",
			})),
		);
		const facts = await listAutoLinkFacts(db, {
			...org,
			domainId: domain.id,
		});
		expect(idsOf(facts).sort()).toEqual(["link-a", "link-b"]);
		const input = {
			id: "auto-edge",
			source: facts.find((f) => f.id === "link-a")!,
			target: facts.find((f) => f.id === "link-b")!,
			relationType: "related_to" as const,
			context: "Same topic",
		};
		const stale = { ...input.source, content: "stale content" };
		expect(await createAutoLinkEdge(db, other, input)).toBe(false);
		expect(await createAutoLinkEdge(db, org, { ...input, source: stale })).toBe(
			false,
		);
		expect(await createAutoLinkEdge(db, org, input)).toBe(true);
		expect(
			await createAutoLinkEdge(db, org, { ...input, id: "replayed-edge" }),
		).toBe(false);
		const ids = [
			"link-a",
			...Array.from({ length: 120 }, (_, i) => `missing-${i}`),
		];
		expect(idsOf(await getEdgesForFacts(db, org, ids))).toEqual(["auto-edge"]);
		expect(await getEdgesForFacts(db, other, ids)).toEqual([]);
		const related = await getRelatedFactsForFacts(db, org, ids);
		expect(related.get("link-a")?.map((fact) => fact.id)).toEqual(["link-b"]);
	});
	it("finds citation dependents in the tenant and tolerates malformed legacy evidence", async () => {
		const observation = "consolidation://observation";
		const summary = "consolidation://standing_summary";
		for (const [id, organizationId, source, sources] of [
			["citation-a", "citations", observation, [{ id: "source" }, null, 42]],
			["citation-b", "citations", summary, [{ id: "source" }]],
			["citation-malformed", "citations", observation, "invalid"],
			["citation-foreign", "other", observation, [{ id: "source" }]],
		] satisfies [string, string, string, JsonValue][])
			await addFact({
				id,
				organizationId,
				source,
				metadata: { consolidation: { evidence: { sources } } },
			});
		const scope = { organizationId: "citations" };
		const dependents = await findCitationDependents(db, scope, ["source"]);
		expect(dependents.sort()).toEqual(["citation-a", "citation-b"]);
	});
	it("replays feedback IDs without overwriting canonical content or another tenant", async () => {
		const fact = {
			id: "feedback",
			...org,
			content: "Original instruction",
			factType: "procedural" as const,
		};
		await insertSessionFeedbackLesson(db, fact);
		const replay = await insertSessionFeedbackLesson(db, {
			...fact,
			content: "Replayed",
		});
		expect(replay.content).toBe(fact.content);
		await expect(
			insertSessionFeedbackLesson(db, { ...fact, ...other }),
		).rejects.toThrow("not persisted");
	});
	it("caps the count of current facts after applying reindex filters", async () => {
		const { id: domainId } = await getOrCreateDomain(db, org, "reindex");
		const filters = { domainId, tediId: "tedi" };
		await addBulk([
			{ id: "reindex-other-domain", tediId: filters.tediId },
			{ id: "reindex-no-tedi", domainId },
			{ id: "reindex-archived", ...filters, archivedAt: old },
			{ id: "reindex-ended", ...filters, validTo: old },
			{ id: "reindex-anchor", ...filters, memoryScope: "graph" },
			{
				id: "reindex-excluded",
				...filters,
				usePolicy: "do_not_inject_automatically",
			},
			{ id: "reindex-live-1", ...filters },
			{ id: "reindex-live-2", ...filters },
		]);

		expect(await countActiveFactsUpTo(db, org, 2, filters)).toEqual({
			count: 2,
			capped: false,
		});
		expect(await countActiveFactsUpTo(db, org, 1, filters)).toEqual({
			count: 1,
			capped: true,
		});
		expect(idsOf(await getActiveFacts(db, org, filters)).sort()).toEqual([
			"reindex-live-1",
			"reindex-live-2",
		]);
	});
	it("holds mined lessons whose evidence disappeared and keeps private search fenced", async () => {
		await addFact({
			id: "mined-missing",
			tediId: "tedi",
			content: "Only use reviewed facts",
			factType: "preference",
			topicKey: "learning-feed:mined",
			...instruction,
			visibility: "private",
			metadata: {
				learningFeed: {
					ownerUserId: "river",
					autoConfirmed: true,
					evidenceEventIds: ["missing-event"],
				},
			},
		});
		expect(
			await listApprovedAgentLessons(db, org, "learning-feed:mined", {
				viewerUserId: "river",
			}),
		).toEqual([]);
		expect((await factOf(org, "mined-missing"))?.metadata).toMatchObject({
			learningFeed: {
				ownerUserId: "river",
				evidence: { state: "held", redistillRequestedAt: expect.any(String) },
			},
		});
		const corrected = (owner: string) =>
			listCorrectedAgentLessons(db, org, owner, "missing-event");
		expect(idsOf(await corrected("river"))).toEqual(["mined-missing"]);
		expect(await corrected("peer")).toEqual([]);
		expect(
			idsOf(
				await listPrivateFactsOfTedis(db, {
					...org,
					tediIds: ["tedi"],
					terms: ["reviewed"],
					limit: 20,
				}),
			),
		).toEqual(["mined-missing"]);
		const visible = await searchFactsWithVisibility(db, {
			...org,
			factType: "preference",
			limit: 20,
		});
		expect(idsOf(visible)).not.toContain("mined-missing");
	});

	it("recalls what a chat taught only for readers of that chat", async () => {
		await db.insert(osWorkspaces).values(
			(["private", "org"] as const).map((visibility) => ({
				id: `chat-${visibility}`,
				...org,
				name: `Chat ${visibility}`,
				visibility,
				ownerUserId: "river",
				createdByKind: "user" as const,
				createdById: "river",
			})),
		);
		for (const [id, sourceSessionId] of [
			["from-private", "workspace:chat-private"],
			["from-org", "workspace:chat-org"],
			["from-home", "agent:main:chat-0f"],
			["from-unknown", "tedi:guest:1"],
		] as const)
			await addFact({
				id,
				tediId: "tedi",
				content: `Quokka launch detail ${id}`,
				visibility: "workspace",
				sourceSessionId,
			});
		const recalled = async (
			chatReader?: Parameters<typeof lexicalRecall>[1]["chatReader"],
		) => {
			const scope = { ...org, tediId: "tedi", chatReader };
			const found = await lexicalRecall(db, scope, "quokka launch", 5_000);
			const hydrated = await hydrateRecall(
				db,
				scope,
				["from-private", "from-org", "from-home", "from-unknown"],
				5_000,
			);
			expect(idsOf(hydrated).sort()).toEqual(
				found.map((item) => item.factId).sort(),
			);
			return idsOf(hydrated).sort();
		};
		expect(await recalled()).toEqual([]);
		expect(await recalled({ userIds: ["river"] })).toEqual([
			"from-org",
			"from-private",
		]);
		expect(
			await recalled({ userIds: [], sessionKey: "agent:main:chat-0f" }),
		).toEqual(["from-home", "from-org"]);
		expect(
			idsOf(await getActiveFacts(db, org)).filter((id) =>
				id.startsWith("from-"),
			),
		).toEqual([]);
	});
});
