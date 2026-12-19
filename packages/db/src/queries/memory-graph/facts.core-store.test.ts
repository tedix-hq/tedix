import { eq } from "drizzle-orm";
import { memoryFactCitations } from "../../schema/memory-fact-citations";
import { readMarks } from "../../schema-pg/core";
import { pgTableDdl } from "../../test/pg-schema-ddl";
import { OrganizationMemoryAdapter } from "./memory-adapter";
import {
	decayConfidence,
	archiveLowConfidence,
	invalidateFact,
	promoteFromProbation,
	expireProbation,
	resetCollapsedConfidence,
} from "./fact-lifecycle";
import {
	createEdge,
	getEdgesForFacts,
	getRelatedFactsForFacts,
	countEdgesForFact,
} from "./edges";
import { consolidateMemory } from "./consolidation";
import { readConsolidation } from "./consolidation-format";
import { listMemoryObservations } from "./observations";
import {
	lexicalRecall,
	graphRecall,
	temporalRecall,
	hydrateRecall,
	recordRecallAccess,
} from "./hybrid-recall";
import { memoryEdges } from "../../schema/memory-edges";
import { type NewMemoryFact } from "../../schema/memory-facts";
import { memoryEntityResolutions } from "../../schema/memory-entities";
import { createMemoryEntity } from "../memory-entities";
import { recordMemoryEntityMention } from "../memory-entity-mentions";
import {
	proposeMemoryEntityResolution,
	reviewMemoryEntityResolutionProposal,
} from "../memory-entity-resolution";
import { setAgentLessonTriggers } from "./agent-lesson-triggers";
import { listApprovedAgentLessons } from "./agent-lessons";
import { listCorrectedAgentLessons } from "./learning-feed-lessons";
import {
	searchFactsWithVisibility,
	countActiveFactsUpTo,
	getActiveFacts,
	listPrivateFactsOfTedis,
} from "./fact-search";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { listAutoLinkFacts, createAutoLinkEdge } from "./auto-linking";
import { findCitationDependents } from "./fact-citations";
import { insertSessionFeedbackLesson } from "./session-feedback";
import { coreTable } from "../../core-store/client";
import { tedis } from "../../schema/tedis";
import { getOrCreateDomain, getDomainByName, listDomains } from "./domains";
import { browseMemory } from "./browse";
import { getRule, listRules, listRuleMiningGuards } from "./rules";
import { getMemoryHealthExtended } from "./health";
import { getMemoryGraphStats } from "./stats";
import { listGaps, getGapStats } from "./gaps";
import {
	recalculateExpertise,
	getExpertise,
	noteFactLearned,
} from "./expertise";
import {
	createCuriosityItem,
	listCuriosityQueue,
	getNextCuriosityItem,
	updateCuriosityStatus,
} from "./curiosity";
import {
	createOptimizationSignal,
	findOpenOptimizationSignal,
	listOptimizationSignals,
	updateSignalStatus,
	getCompiledPatterns,
	getOptimizationBacklog,
} from "./optimization-signals";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../../client";
import { createDbClient } from "../../client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedStore } from "../../test/migrated-stores";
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
	updateFact,
} from "./facts";

type FactInput = Pick<NewMemoryFact, "id"> & Partial<NewMemoryFact>;
const org = { organizationId: "org" };
const other = { organizationId: "other" };
const old = "2024-01-01T00:00:00.000Z";
const instruction = {
	reviewStatus: "confirmed",
	usePolicy: "can_use_as_instruction",
} as const;
const idsOf = (rows: { id: string }[]) => rows.map((r) => r.id);
const provenance = (surface: string) => ({
	actor: { id: "fixture", kind: "agent" as const },
	source: { surface },
});

for (const store of ["d1", "postgres"] as const)
	describe(store, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		let pgEngine: Awaited<ReturnType<typeof createMigratedStore>>["engine"];
		const addFact = (fact: FactInput) =>
			createFact(db, {
				...org,
				content: fact.id,
				factType: "technical",
				...fact,
			});
		const factOf = (scope: { organizationId: string }, id: string) =>
			getFactById(db, scope, id);
		const addBulk = async (facts: FactInput[], scope = org) => {
			const rows = facts.map((fact) => ({
				...scope,
				content: fact.id,
				factType: "technical" as const,
				confidence: 0.9,
				visibility: "org" as const,
				validFrom: null,
				...fact,
			}));
			for (let i = 0; i < rows.length; i += 20)
				await createFacts(db, scope, rows.slice(i, i + 20));
		};
		beforeAll(async () => {
			const parents =
				"INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'),('other','Other','other'),('citations','Citations','citations'),('ports','Ports','ports'),('decay','Decay','decay'),('gap-severity','Gap severity','gap-severity')";
			const fixture = await createMigratedStore(store);
			close = fixture.close;
			pgEngine = fixture.engine;
			if (fixture.sqlite) {
				fixture.sqlite.exec(parents);
				db = createDbClient(
					createD1Facade(fixture.sqlite, { maxBoundParams: 100 }),
				);
			} else {
				db = fixture.db;
				await pgEngine!.exec(parents);
				// The migration chain lacks read_marks; use native DDL for query parity.
				for (const ddl of pgTableDdl(readMarks))
					await pgEngine!.exec(
						ddl.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS "),
					);
			}
			await db.insert(coreTable(db, tedis)).values({
				id: "tedi",
				...org,
				name: "Tedi",
				slug: "tedi",
			});
		}, 120_000); // Postgres migration passed 30 s at host load 60 (17 Dec 2026).
		afterAll(async () => {
			await close?.();
		});
		it("preserves adapter CAS, consolidation history, lifecycle writes and edge set reads", async () => {
			const scope = { organizationId: "ports" };
			const memory = new OrganizationMemoryAdapter(db, scope);
			const write = { key: "adapter-port", provenance: provenance("fixture") };
			await memory.write({ ...write, value: "original", review: "approved" });
			await memory.write({ ...write, value: "updated" });
			expect(
				(await memory.history("adapter-port")).map((r) => r.value),
			).toEqual(["original", "updated"]);
			expect((await memory.list("adapter-")).map((r) => r.key)).toEqual([
				"adapter-port",
			]);
			for (const id of ["source-a", "source-b"])
				await addFact({
					id,
					...scope,
					content: `Evidence ${id}`,
					confidence: 0.8,
					topicKey: "port-topic",
					status: "active",
					visibility: "org",
					memoryScope: "org",
					validFrom: null,
				});
			expect(
				await consolidateMemory(db, scope, { topicKey: "port-topic" }),
			).toMatchObject({ observations: 1, overflow: 0 });
			let observations = await listMemoryObservations(db, scope);
			expect(observations).toHaveLength(2);
			const citations = coreTable(db, memoryFactCitations);
			for (const observation of observations)
				expect(
					(
						await db
							.select({ id: citations.citedFactId })
							.from(citations)
							.where(eq(citations.consolidatedFactId, observation.id))
					)
						.map((r) => r.id)
						.sort(),
				).toEqual(["source-a", "source-b"]);

			await invalidateFact(db, scope, "source-a", "withdrawn");
			observations = await listMemoryObservations(db, scope, {
				includeHistory: true,
			});
			expect(observations.some((r) => readConsolidation(r)?.isHistory)).toBe(
				true,
			);
			expect((await factOf(scope, "source-a"))?.metadata).toMatchObject({
				invalidationReason: "withdrawn",
			});
			await createEdge(db, scope, {
				id: "port-edge",
				sourceFactId: "source-a",
				targetFactId: "source-b",
				relationType: "related_to",
			});
			const ids = [
				"source-a",
				...Array.from({ length: 120 }, (_, i) => `missing-${i}`),
			];
			expect(idsOf(await getEdgesForFacts(db, scope, ids))).toEqual([
				"port-edge",
			]);
			expect(await getEdgesForFacts(db, other, ids)).toEqual([]);
			expect(await countEdgesForFact(db, scope, "source-a")).toBe(1);
			expect(
				idsOf((await getRelatedFactsForFacts(db, scope, ids)).get("source-a")!),
			).toEqual(["source-b"]);
			const lifecycle = { ...scope, createdAt: old, updatedAt: old };
			const probation = { ...lifecycle, status: "probation" as const };
			await addFact({ id: "decay-port", ...probation, validFrom: null });
			const only = { factIds: ["decay-port"] };
			await recordFactAccess(db, scope, "decay-port");
			expect(await promoteFromProbation(db, scope)).toBeGreaterThanOrEqual(1);
			await updateFact(db, scope, "decay-port", { confidence: 0.05 });
			expect(await resetCollapsedConfidence(db, scope, 0.8, only.factIds)).toBe(
				1,
			);
			expect(await archiveLowConfidence(db, scope, 0.9, only)).toMatchObject({
				count: 1,
				archivedIds: ["decay-port"],
			});
			await addFact({ id: "expire-port", ...probation });
			expect((await expireProbation(db, scope)).expiredIds).toContain(
				"expire-port",
			);
		});

		it("decays a whole organization in bounded chunks", async () => {
			const scope = { organizationId: "decay" };
			const ids = ["d1", "d2", "d3", "d4", "d5"];
			for (const [index, id] of ids.entries())
				await addFact({
					id,
					...scope,
					createdAt: `2024-01-01T00:00:0${index}.000Z`,
					updatedAt: old,
					confidence: 0.8,
				});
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
				{ id: "recall-foreign", ...other },
			];
			for (const row of recallRows)
				await addFact({
					content: `Neptune ${row.id}`,
					confidence: 0.9,
					visibility: "org",
					validFrom: null,
					...row,
				});
			await db.insert(coreTable(db, memoryEdges)).values([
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
			const linkedAt = "2026-11-26T00:00:00.000Z";
			await createMemoryEntity(db, {
				id: "recall-entity",
				...org,
				entityType: "concept",
				displayName: "Ocean",
				now: linkedAt,
			});
			await recordMemoryEntityMention(db, {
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
			});
			await proposeMemoryEntityResolution(db, {
				id: "recall-decision",
				...org,
				clientProposalKey: "recall-decision",
				mentionId: "recall-mention",
				targetEntityId: "recall-entity",
				confidence: 0.9,
				rationale: "fixture",
				proposedBy: { type: "system", id: "fixture" },
				proposedAt: linkedAt,
			});
			await reviewMemoryEntityResolutionProposal(db, {
				...org,
				decisionId: "recall-decision",
				expectedDecisionVersion: 0,
				outcome: "accept",
				reviewer: { type: "system", id: "reviewer" },
				reviewRationale: "fixture",
				resolutionId: "recall-resolution",
				reviewedAt: linkedAt,
			});
			const resolutions = coreTable(db, memoryEntityResolutions);
			await expect(
				db.delete(resolutions).where(eq(resolutions.id, "recall-resolution")),
			).rejects.toThrow();

			const recallIds = (rows: { factId: string }[]) =>
				rows.map((r) => r.factId).filter((id) => id.startsWith("recall-"));
			expect(recallIds(await lexicalRecall(db, scope, "Neptune", 450))).toEqual(
				["recall-current"],
			);
			expect(recallIds(await lexicalRecall(db, scope, "Ocean"))).toEqual([
				"recall-current",
			]);
			// A name matches as a run of consecutive query terms.
			for (const query of ["ocean", "storms near the Ocean today"])
				expect(recallIds(await graphRecall(db, scope, query))).toEqual([
					"recall-current",
					"recall-ending",
					"recall-inbound",
				]);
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
			expect(idsOf(await hydrateRecall(db, owner, ["recall-private"]))).toEqual(
				["recall-private"],
			);
			// A budget runs each arm in a statement_timeout batch on Postgres;
			// rows must map exactly as the plain statement's do.
			for (const read of [
				(budget?: number) => graphRecall(db, scope, "ocean", budget),
				(budget?: number) => temporalRecall(db, scope, "2026-11-26", budget),
				(budget?: number) =>
					hydrateRecall(db, scope, ["recall-current"], budget),
			])
				expect(await read(5_000)).toEqual(await read());
			await recordRecallAccess(db, scope, [
				"recall-current",
				"recall-current",
				"recall-foreign",
			]);
			await recordRecallAccess(db, scope, ["recall-current"]);
			expect((await factOf(scope, "recall-current"))?.accessCount).toBe(1);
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
		it.runIf(store === "postgres")(
			"keeps exact lexical ranking during and after vector backfill",
			async () => {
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
			},
		);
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
			expect(await findCurrentFactsByTopicKey(db, org, "topic")).toHaveLength(
				12,
			);
			expect((await findFactBySourceHash(db, org, "hash"))?.confidence).toBe(
				0.5,
			);
			const ids = [
				...Array.from({ length: 120 }, (_, i) => `f${i}`),
				"foreign",
			];
			expect(await getFactsByIds(db, org, ids)).toHaveLength(12);
			await recordFactUsage(db, org, [...ids, "f0", "f1"], "used");
			let fact = await factOf(org, "f1");
			expect(fact?.usageCount).toBe(2);
			expect(fact?.confidence).toBeCloseTo(0.5 * 1.02 ** 2);
			expect(fact?.metadata).toEqual({ example: ["json", 1] });
			expect((await factOf(org, "f0"))?.confidence).toBe(1);
			await updateFact(db, org, "f1", { confidence: 0.11 });
			await recordFactUsage(db, org, ["f1", "foreign"], "wrong");
			expect((await factOf(org, "f1"))?.confidence).toBe(0.1);
			await recordFactVerification(db, org, "f1", 20);
			await recordFactAccess(db, org, "f1");
			fact = await factOf(org, "f1");
			expect(fact?.confidence).toBe(1);
			expect(fact?.accessCount).toBe(1);
			expect(fact?.lastVerifiedAt).toMatch(/^\d{4}-/);
			expect((await factOf(other, "foreign"))?.confidence).toBe(0.7);
			await expect(
				updateFact(db, org, "f1", { organizationId: "other" }),
			).rejects.toThrow("organization cannot change");
		});
		it("keeps rule ownership, JSON history and literal search filters across both stores", async () => {
			// PGlite defaults to byte ordering, which masks locale-sensitive prefix ranges.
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
			const memory = new OrganizationMemoryAdapter(db, org);
			const { fact: written } = await memory.create(
				{
					id: "rule-org",
					...org,
					content: "A newly written rule",
					factType: "preference",
					topicKey: "learning-feed:written:rule-org",
					visibility: "org",
					...instruction,
					metadata: {
						learningFeed: { authored: true },
						managedRule: { origin: "written" },
					},
				},
				provenance("rules"),
			);
			expect(await getRule(db, org, "river", written.id)).toEqual(written);
			// The private rule's owner can still fetch it directly by ID.
			expect(await getRule(db, org, "river", "rule-river")).toMatchObject({
				id: "rule-river",
			});
			const page = { limit: 20, offset: 0 };
			expect(
				idsOf(
					await listRules(db, org, "river", { ...page, state: "active" }),
				).sort(),
			).toEqual(["rule-org", "rule-river"]);
			const approved = await listApprovedAgentLessons(
				db,
				org,
				"learning-feed:",
				{ viewerUserId: "river" },
			);
			expect(idsOf(approved).sort()).toEqual(["rule-org", "rule-river"]);
			const rule = approved.find((r) => r.id === "rule-river")!;
			// The second write still carries the metadata the first changed.
			for (const [keyword, applied] of [
				["database", true],
				["stale", false],
			] as const)
				expect(
					await setAgentLessonTriggers(db, org, rule, { keywords: [keyword] }),
				).toBe(applied);
			expect(await getRule(db, org, "river", "rule-peer")).toBeNull();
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
			const before = await getMemoryGraphStats(db, org);
			const domain = await getOrCreateDomain(db, org, "Testing");
			expect((await getDomainByName(db, org, "Testing"))?.id).toBe(domain.id);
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
			expect(
				await recalculateExpertise(db, org, "tedi", domain.id),
			).toMatchObject({ factCount: 1, avgConfidence: 0.8 });
			expect(await getExpertise(db, org, "tedi")).toHaveLength(1);
			expect(
				await noteFactLearned(db, org, "tedi", domain.id, 0.6),
			).toMatchObject({ factCount: 2, avgConfidence: 0.7 });
			const queue = { ...org, tediId: "tedi", domain: "testing" };
			const item = await createCuriosityItem(db, {
				id: "curiosity",
				...queue,
				topic: "What next?",
				reason: "A gap was found",
				source: "gap_detection",
			});
			expect((await getNextCuriosityItem(db, org, "tedi"))?.id).toBe(item.id);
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
			expect(idsOf(await getOptimizationBacklog(db, org))).toEqual(["signal"]);
			await updateSignalStatus(db, other, "signal", "dismissed");
			expect((await listOptimizationSignals(db, org))[0]?.status).toBe(
				"detected",
			);
			await updateSignalStatus(db, org, "signal", "completed");
			expect(await getCompiledPatterns(db, org, "tedi")).toEqual([]);
			await addFact({ id: "gap", domainId: domain.id, factType: "gap" });
			const stats = await getMemoryGraphStats(db, org);
			expect(stats.totalFacts).toBe(before.totalFacts + 2);
			expect(stats.totalDomains).toBe(before.totalDomains + 1);
			expect(await getMemoryHealthExtended(db, org)).toMatchObject({
				activeFacts: before.totalFacts + 2,
				totalDomains: before.totalDomains + 1,
				totalGaps: 1,
				curiosityQueue: { queued: 0, exploring: 0, completedTotal: 1 },
			});
		});
		it("filters before paging and counts all active gaps by severity", async () => {
			const scope = { organizationId: "gap-severity" };
			const domain = await getOrCreateDomain(db, scope, "Severity");
			const gap = { ...scope, domainId: domain.id, factType: "gap" as const };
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
		it("rechecks auto-link permissions and source content inside the write", async () => {
			const domain = await getOrCreateDomain(db, org, "Links");
			for (const id of ["link-a", "link-b", "link-private"])
				await addFact({
					id,
					domainId: domain.id,
					visibility: id === "link-private" ? "private" : "org",
					reviewStatus: "confirmed",
				});
			const facts = await listAutoLinkFacts(db, {
				...org,
				domainId: domain.id,
				factIds: ["link-a", "link-b", "link-private"],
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
			expect(
				await createAutoLinkEdge(db, org, { ...input, source: stale }),
			).toBe(false);
			expect(await createAutoLinkEdge(db, org, input)).toBe(true);
			expect(
				await createAutoLinkEdge(db, org, { ...input, id: "replayed-edge" }),
			).toBe(false);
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
			for (const content of [fact.content, "Replayed"])
				expect(
					(await insertSessionFeedbackLesson(db, { ...fact, content })).content,
				).toBe(fact.content);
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
			expect(
				await getActiveFacts(db, org, { ...filters, limit: 1 }),
			).toHaveLength(1);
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
				limit: 500,
			});
			expect(idsOf(visible)).not.toContain("mined-missing");
			expect(await countActiveFactsUpTo(db, org, 1)).toEqual({
				count: 1,
				capped: true,
			});
		});
	});
