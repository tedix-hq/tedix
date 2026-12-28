import { eq, sql } from "drizzle-orm";
import type { SQLInputValue } from "node:sqlite";
import {
	afterEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import { createDbClient } from "../../client";
import { memoryFacts } from "../../schema/memory-facts";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createMigratedPostgres } from "../../test/test-postgres";
import { auditMemoryGraph } from "../memory-audit";
import { browseMemory } from "../tenant-memory/browse";
import { getOrCreateDomain } from "../tenant-memory/domains";
import { findCitationDependents } from "../tenant-memory/fact-citations";
import {
	createFact,
	findCurrentFactsByTopicKey,
	findFactBySourceHash,
	getFactById,
} from "../tenant-memory/facts";
import {
	hydrateRecall,
	recordRecallAccess,
	temporalRecall,
} from "../tenant-memory/hybrid-recall";
import { lexicalRecall } from "../tenant-memory/lexical-recall";
import {
	findCurrentFactsByTopicKey as sharedTopicFacts,
	findFactBySourceHash as sharedSourceFact,
	createFact as createSharedFact,
} from "./facts";
import { selectMemoryStore, type TenantMemoryStorage } from "./tenant-store";

const scope = {
	organizationId: "fictional-grove",
	tediId: "tedi-a",
	now: "2026-11-05T12:00:00.000Z",
};
const orgScope = { organizationId: scope.organizationId };
const otherOrg = { organizationId: "fictional-other" };
const databases: ReturnType<typeof createMigratedSqlite>[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
});

function fixture(plane: "platform-d1" | "do-local-sqlite") {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	databases.push(sqlite);
	const storage: TenantMemoryStorage = {
		sql: {
			exec(query, ...bindings) {
				const statement = sqlite.prepare(query);
				const columnNames = statement.columns().map((column) => column.name);
				statement.setReturnArrays(true);
				// setReturnArrays(true) makes rows arrays; node:sqlite's types still say objects.
				const rows = statement.all(
					...(bindings as SQLInputValue[]),
				) as unknown as (string | number | null | ArrayBuffer)[][];
				return {
					columnNames,
					raw: () => rows.values(),
					rowsRead: rows.length,
					rowsWritten: 0,
				};
			},
		},
		transactionSync(callback) {
			sqlite.exec("BEGIN");
			try {
				const result = callback();
				sqlite.exec("COMMIT");
				return result;
			} catch (error) {
				sqlite.exec("ROLLBACK");
				throw error;
			}
		},
	};
	const selected = selectMemoryStore(
		plane === "do-local-sqlite"
			? { plane, storage }
			: { plane, db: createDbClient(createD1Facade(sqlite)) },
	);
	const add = (
		id: string,
		more: Partial<typeof memoryFacts.$inferInsert> = {},
	) =>
		createFact(selected.db, {
			id,
			organizationId: scope.organizationId,
			tediId: scope.tediId,
			domainId: "fictional-domain",
			content: "Cobalt migration uses workspace stores",
			factType: "technical",
			visibility: "org",
			confidence: 0.8,
			reviewStatus: "confirmed",
			memoryScope: "org",
			usePolicy: "can_use_as_evidence",
			validFrom: "2026-11-04T10:00:00.000Z",
			createdAt: "2026-11-04T10:00:00.000Z",
			...more,
		});
	return { ...selected, add };
}

describe.each(["do-local-sqlite"] as const)(
	"memory store parity: %s",
	(plane) => {
		it("fences recall, access counters and edges by tenant", async () => {
			const { db, add } = fixture(plane);
			await add("match");
			await add("foreign", otherOrg);
			await add("private", { visibility: "private", tediId: "other" });
			await add("archived", { archivedAt: scope.now });
			await add("rejected", { reviewStatus: "rejected" });
			expect(
				(await lexicalRecall(db, scope, "cobalt workspace")).map(
					(row) => row.factId,
				),
			).toEqual(["match"]);
			const hydrated = await hydrateRecall(db, scope, [
				"match",
				"foreign",
				"private",
			]);
			expect(hydrated.map((row) => row.id)).toEqual(["match"]);
			await recordRecallAccess(db, orgScope, ["match", "foreign"]);
			expect((await getFactById(db, orgScope, "match"))?.accessCount).toBe(1);
			expect((await getFactById(db, otherOrg, "foreign"))?.accessCount).toBe(0);

			await expect(
				db.run(sql`INSERT INTO memory_edges(id,source_fact_id,target_fact_id,relation_type)
			VALUES ('foreign-edge','match','foreign','related_to')`),
			).rejects.toThrow();
			await db.run(sql`INSERT INTO memory_edges(id,source_fact_id,target_fact_id,relation_type)
			VALUES ('local-edge','match','archived','related_to')`);
		});

		it("returns team memories of a date beside a busy tedi's newer notes", async () => {
			const { db, add } = fixture(plane);
			for (let i = 0; i < 60; i++)
				await add(`own-${i}`, {
					visibility: "private",
					validFrom: "2026-11-04T11:00:00.000Z",
				});
			await add("team");
			await add("peer", { visibility: "private", tediId: "other" });
			const found = (await temporalRecall(db, scope, "yesterday")).map(
				(row) => row.factId,
			);
			expect(found).toHaveLength(40);
			expect(found.slice(0, 2)).toContain("team");
			expect(found).not.toContain("peer");
		});

		it("lets only a rule that was in use put another memory out of use", async () => {
			const { db, add } = fixture(plane);
			const rule = {
				topicKey: "learning-feed:cobalt",
				reviewStatus: "pending",
			};
			await add("old");
			await add("rule", rule as Partial<typeof memoryFacts.$inferInsert>);
			await db.run(sql`INSERT INTO memory_edges(id,source_fact_id,target_fact_id,relation_type)
			VALUES ('edge','rule','old','supersedes')`);
			const found = async () =>
				(await lexicalRecall(db, scope, "cobalt workspace")).map(
					(row) => row.factId,
				);
			expect(await found()).toEqual(["old"]);
			for (const metadata of [
				{ memoryAdapterRevisions: [{ review: "approved" }] },
				{ learningFeed: { autoConfirmed: true } },
			]) {
				await db.run(
					sql`UPDATE memory_facts SET metadata = ${JSON.stringify(metadata)} WHERE id = 'rule'`,
				);
				expect(await found()).toEqual([]);
			}
			// One that only waited and was replaced is in no view either.
			await db.run(
				sql`UPDATE memory_facts SET review_status = 'superseded', metadata = '{"onlyWaited":true}', created_at = '2020-01-01' WHERE id = 'rule'`,
			);
			const stale = await browseMemory(db, {
				...orgScope,
				view: "stale",
				orderBy: "updated",
				limit: 20,
				offset: 0,
			});
			expect(stale.facts.map((fact) => fact.id)).not.toContain("rule");
			expect(await found()).toEqual(["old"]);
		});

		it("withdraws a shared answer only for a person's own answer in Tedix OS", async () => {
			const { db, add } = fixture(plane);
			const event = (id: string, answer: string, marks: object) =>
				db.run(sql`INSERT INTO learning_interaction_events(id,organization_id,actor_type,actor_id,client_event_id,signal_class,event_kind,scope_kind,scope_id,surface,target_type,target_id,metadata,occurred_at)
				VALUES (${id},${scope.organizationId},'user','river',${id},'quality',${id === "first" ? "answered" : "edited"},'organization',${scope.organizationId},'decision_capture','work_interaction','question',${JSON.stringify({ answer, ...marks })},${id === "first" ? "2026-11-01T10:00:00.000Z" : "2026-11-02T10:00:00.000Z"})`);
			await event("first", "Wait until Monday", {});
			await add("lesson", {
				metadata: {
					learningFeed: {
						evidence: {
							version: 1,
							state: "live",
							supportCount: 1,
							sources: [
								{ kind: "decision", id: "first", quote: "Wait until Monday" },
							],
						},
					},
				},
			});
			const kept = async () =>
				(await hydrateRecall(db, scope, ["lesson"])).map((row) => row.id);
			expect(await kept()).toEqual(["lesson"]);
			await event("unmarked", "Release at once", {});
			expect(await kept()).toEqual(["lesson"]);
			await event("marked", "Release at once", {
				serverObserved: true,
				answeredInTedixOs: true,
			});
			expect(await kept()).toEqual([]);
		});

		it("preserves exact-topic and Relations v2 lookups", async () => {
			const { db, add } = fixture(plane);
			await add("topic", {
				topicKey: "storage/cobalt",
				sourceHash: "hash-cobalt",
			});
			await add("wrong", { topicKey: "storage/cobalt-extra" });
			expect(
				(await findCurrentFactsByTopicKey(db, orgScope, "storage/cobalt")).map(
					(row) => row.id,
				),
			).toEqual(["topic"]);
			expect(
				(await findFactBySourceHash(db, orgScope, "hash-cobalt"))?.id,
			).toBe("topic");
			expect(
				await findFactBySourceHash(db, otherOrg, "hash-cobalt"),
			).toBeUndefined();
			const domain = await getOrCreateDomain(db, orgScope, "storage");
			expect(await getOrCreateDomain(db, orgScope, "storage")).toEqual(domain);
		});

		it("keeps citations and full-text search in sync through updates and deletion", async () => {
			const { db, add } = fixture(plane);
			await add("source", { content: "Original evidence" });
			await add("replacement", { content: "Revised evidence" });
			await add("summary", {
				source: "consolidation://observation",
				metadata: {
					consolidation: { evidence: { sources: [{ id: "source" }] } },
				},
			});
			expect(await findCitationDependents(db, orgScope, ["source"])).toEqual([
				"summary",
			]);
			const summary = eq(memoryFacts.id, "summary");
			await db.batch([
				db
					.update(memoryFacts)
					.set({
						content: "Amber harbour",
						metadata: {
							consolidation: { evidence: { sources: [{ id: "replacement" }] } },
						},
					})
					.where(summary),
			]);
			expect(await findCitationDependents(db, orgScope, ["source"])).toEqual(
				[],
			);
			expect(
				await findCitationDependents(db, orgScope, ["replacement"]),
			).toEqual(["summary"]);
			expect(await lexicalRecall(db, scope, "cobalt")).toEqual([]);
			expect(
				(await lexicalRecall(db, scope, "amber")).map((row) => row.factId),
			).toEqual(["summary"]);
			await db.delete(memoryFacts).where(summary);
			expect(
				await findCitationDependents(db, orgScope, ["replacement"]),
			).toEqual([]);
			expect(await lexicalRecall(db, scope, "amber")).toEqual([]);
		});

		it("filters audit results by source prefix and organization", async () => {
			const { auditDb, add } = fixture(plane);
			const prefix = "skill://fictional-run";
			await add("match", { source: `${prefix}/result` });
			await add("wrong-prefix", { source: `other://${prefix}` });
			await add("foreign", {
				...otherOrg,
				source: `${prefix}/foreign`,
			});
			const audit = await auditMemoryGraph(
				{ db: auditDb, ...orgScope, tediId: scope.tediId },
				{ scope: "org", source_prefix: prefix },
			);
			expect(audit.facts.map((row) => row.id)).toEqual(["match"]);
		});

		it("rolls back the complete batch on failure", async () => {
			const { db } = fixture(plane);
			await expect(
				db.batch([
					db.run(
						sql`INSERT INTO memory_facts(id,organization_id,content,fact_type) VALUES ('rollback',${scope.organizationId},'test','technical')`,
					),
					db.run(
						sql`INSERT INTO memory_facts(id,organization_id,content,fact_type) VALUES ('rollback',${scope.organizationId},'duplicate','technical')`,
					),
				]),
			).rejects.toThrow();
			expect(
				await db.all(sql`SELECT id FROM memory_facts WHERE id='rollback'`),
			).toEqual([]);
		});
	},
);

it("scopes Postgres memory audit prefixes and fact lookups to the tenant", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.query(
		`INSERT INTO organizations(id,name,slug) VALUES ($1,'Grove',$1),($2,'Other',$2)`,
		[orgScope.organizationId, otherOrg.organizationId],
	);
	const prefix = "skill://fictional-run";
	const topicKey = "storage/cobalt";
	const sourceHash = "hash-cobalt";
	await createSharedFact(db, {
		...orgScope,
		id: "match",
		content: "Cobalt migration uses workspace stores",
		factType: "technical",
		visibility: "org",
		memoryScope: "org",
		source: `${prefix}/result`,
		topicKey,
		sourceHash,
	});
	await createSharedFact(db, {
		...orgScope,
		id: "longer-topic",
		content: "A different topic about storage",
		factType: "technical",
		visibility: "org",
		memoryScope: "org",
		source: `other://${prefix}`,
		topicKey: `${topicKey}-extra`,
	});
	await createSharedFact(db, {
		...otherOrg,
		id: "foreign",
		content: "Another tenant's result",
		factType: "technical",
		visibility: "org",
		memoryScope: "org",
		source: `${prefix}/foreign`,
		topicKey,
	});

	const audit = await auditMemoryGraph(
		{ db, ...orgScope, tediId: scope.tediId },
		{ scope: "org", source_prefix: prefix },
	);
	expect(audit.facts.map((row) => row.id)).toEqual(["match"]);
	expect(
		(await sharedTopicFacts(db, orgScope, topicKey)).map((row) => row.id),
	).toEqual(["match"]);
	expect((await sharedSourceFact(db, orgScope, sourceHash))?.id).toBe("match");
	expect(await sharedSourceFact(db, otherOrg, sourceHash)).toBeUndefined();
});
