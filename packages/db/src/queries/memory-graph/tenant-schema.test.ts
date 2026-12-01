import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import {
	afterEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import { tenantStoreMigrations } from "../../tenant-store/migrations";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createMigratedStore } from "../../test/migrated-stores";
import { createDbClient } from "../../client";
import { createD1Facade } from "../../test/d1-facade";
import { coreTable } from "../../core-store/client";
import { organizations } from "../../schema/organizations";
import { tedis } from "../../schema/tedis";
import { memoryFactCitations } from "../../schema/memory-fact-citations";
import {
	queryMemory,
	queryOwnedMemory,
	type MemoryQueryConfig,
} from "./tenant-rpc";
import { SearchResultSchema } from "@tedix/api-contract/schemas/memory-graph";
import { createFact, findCurrentFactsByTopicKey, getFactById } from "./facts";
import { hydrateRecall, lexicalRecall, temporalRecall } from "./hybrid-recall";
import { findCitationDependents } from "./fact-citations";

const databases: DatabaseSync[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
});
function tenant(beforeMigration?: string) {
	const db = new DatabaseSync(":memory:");
	databases.push(db);
	db.exec("PRAGMA foreign_keys=ON");
	for (const [name, migration] of Object.entries(tenantStoreMigrations))
		if (!beforeMigration || name < beforeMigration) db.exec(migration);
	return db;
}
const memoryTables = [
	"memory_domains",
	"tedi_expertise",
	"tedi_curiosity_queue",
	"tedi_optimization_signals",
	"memory_facts",
	"memory_edges",
	"memory_fact_org_counts",
	"memory_edge_org_counts",
	"memory_entities",
	"memory_entity_mentions",
	"memory_entity_aliases",
	"memory_entity_resolution_heads",
	"memory_entity_resolution_decisions",
	"memory_entity_resolutions",
	"memory_fact_citations",
	"memory_fact_citation_backfills",
	"graph_projection_outbox",
];

describe("workspace memory migration contract", () => {
	it("backfills existing edge totals and maintains them through self-edge cascades", () => {
		const migration = "20261120155410_memory_edge_org_totals";
		const local = tenant(migration);
		local.exec(`
			INSERT INTO memory_store_identity VALUES (1,'fictional-org','organization','fictional-org','2026-11-20');
			INSERT INTO memory_facts(id,organization_id,content,fact_type) VALUES
				('a','fictional-org','First','technical'), ('b','fictional-org','Second','technical');
			INSERT INTO memory_edges(id,source_fact_id,target_fact_id,relation_type) VALUES ('ab','a','b','related_to');
		`);
		local.exec(tenantStoreMigrations[migration]!);
		const total = () =>
			local
				.prepare(
					"SELECT total FROM memory_edge_org_counts WHERE organization_id='fictional-org'",
				)
				.get()?.total;
		expect(total()).toBe(1);
		local.exec(
			"INSERT INTO memory_edges(id,source_fact_id,target_fact_id,relation_type) VALUES ('aa','a','a','related_to')",
		);
		expect(total()).toBe(2);
		local.exec("DELETE FROM memory_facts WHERE id='a'");
		expect(total()).toBe(0);
		expect(
			local.prepare("SELECT count(*) AS n FROM memory_edges").get()?.n,
		).toBe(0);
	});

	it("binds immutable memory owners without permitting workspace reclassification or foreign rows", () => {
		const local = tenant();
		local.exec(
			"INSERT INTO memory_store_identity VALUES (1,'fictional-org','organization','fictional-org','2026-11-08')",
		);
		local.exec(
			"INSERT INTO memory_facts(id,organization_id,content,fact_type) VALUES ('owned','fictional-org','unchanged','technical')",
		);
		expect(() =>
			local.exec(
				"INSERT INTO memory_facts(id,organization_id,content,fact_type) VALUES ('foreign','fictional-other','private','technical')",
			),
		).toThrow("outside this workspace");
		expect(() =>
			local.exec(
				"INSERT INTO tenant_store_identity VALUES (1,'fictional-org','workspace-a','2026-11-08')",
			),
		).toThrow("cannot become workspaces");
		expect(() =>
			local.exec(
				"UPDATE memory_store_identity SET owner_id='another-owner',kind='personal'",
			),
		).toThrow("immutable");
		expect(() => local.exec("DELETE FROM memory_store_identity")).toThrow(
			"immutable",
		);
		expect(() =>
			local.exec(
				"INSERT OR REPLACE INTO memory_store_identity VALUES (1,'fictional-org','personal','principal-b','2026-11-08')",
			),
		).toThrow("immutable");
		const legacy = tenant();
		legacy.exec(
			"INSERT INTO tenant_store_identity VALUES (1,'fictional-org','workspace-a','2026-11-08')",
		);
		expect(() =>
			legacy.exec(
				"INSERT INTO memory_store_identity VALUES (1,'fictional-org','organization','fictional-org','2026-11-08')",
			),
		).toThrow("silently reclassified");
	});

	it("serves organization-only D1 memory and rejects unsupported scoped fallback", async () => {
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		databases.push(sqlite);
		const db = createDbClient(createD1Facade(sqlite));
		const config = { plane: "platform-d1", db } as const;
		const owner = {
			kind: "organization",
			organizationId: "fictional-org",
		} as const;
		const access = {
			organizationId: owner.organizationId,
			principalId: "principal-a",
			workspaceIds: ["workspace-a"],
		};
		await queryOwnedMemory(config, owner, access, {
			operation: "createFact",
			input: {
				id: "org-owned",
				content: "unchanged org policy",
				factType: "technical",
				visibility: "private",
				tediId: "tedi-a",
			},
		});
		expect(
			(
				await queryOwnedMemory(
					config,
					owner,
					{ ...access, workspaceIds: [] },
					{ operation: "getFact", input: { factId: "org-owned" } },
				)
			)?.tediId,
		).toBe("tedi-a");
		for (const scoped of [
			{ ...owner, kind: "workspace", workspaceId: "workspace-a" },
			{ ...owner, kind: "personal", principalId: "principal-a" },
		] as const)
			await expect(
				queryOwnedMemory(config, scoped, access, {
					operation: "getFact",
					input: { factId: "org-owned" },
				}),
			).rejects.toThrow("owner-partitioned store");
	});

	it("copies and restores one explicit owner with fact, citation and recall parity", async () => {
		const platform = createMigratedSqlite({ foreignKeys: false });
		databases.push(platform);
		const local = tenant();
		const organizationId = "fictional-org";
		const now = "2026-11-08T12:00:00.000Z";
		local
			.prepare(
				"INSERT INTO memory_store_identity VALUES (1,?,'organization',?,?)",
			)
			.run(organizationId, organizationId, now);
		const source = createDbClient(createD1Facade(platform));
		const target = createDbClient(createD1Facade(local));
		const { db: core, close } = await createMigratedStore("postgres");
		onTestFinished(close);
		await core.insert(coreTable(core, organizations)).values({
			id: organizationId,
			slug: organizationId,
			name: "Fictional org",
		});
		await core.insert(coreTable(core, tedis)).values(
			["tedi-a", "tedi-b"].map((id) => ({
				id,
				organizationId,
				slug: id,
				name: id,
			})),
		);
		for (const [id, visibility, tediId, usePolicy, memoryScope] of [
			["org", "org", "tedi-a", "can_use_as_evidence", "org"],
			["shared", "shared", "tedi-a", "can_use_as_instruction", "tedi"],
			["private-a", "private", "tedi-a", "requires_user_confirmation", "tedi"],
			["private-b", "private", "tedi-b", "can_use_as_evidence", "tedi"],
			["excluded", "org", "tedi-a", "do_not_inject_automatically", "org"],
		] as const) {
			const input = {
				id,
				organizationId,
				tediId,
				visibility,
				usePolicy,
				memoryScope,
				content: "Cobalt migration decision",
				factType: "decision" as const,
				topicKey: "storage/cobalt",
				reviewStatus: "confirmed" as const,
				validFrom: "2026-11-07T10:00:00.000Z",
				createdAt: "2026-11-07T10:00:00.000Z",
				updatedAt: "2026-11-07T10:00:00.000Z",
				source: id === "excluded" ? "consolidation://observation" : null,
				metadata:
					id === "excluded"
						? {
								consolidation: { evidence: { sources: [{ id: "org" }] } },
							}
						: null,
			};
			const coreFact = await createFact(core, input);
			expect(await createFact(source, input)).toEqual(coreFact);
			await createFact(target, coreFact);
		}
		const sourceRows = platform
			.prepare("SELECT * FROM memory_facts ORDER BY id")
			.all();
		expect(
			local.prepare("SELECT * FROM memory_facts ORDER BY id").all(),
		).toEqual(sourceRows);
		for (const { id } of sourceRows) {
			expect(await getFactById(target, { organizationId }, String(id))).toEqual(
				await getFactById(core, { organizationId }, String(id)),
			);
		}
		const coreLinks = await core
			.select()
			.from(coreTable(core, memoryFactCitations));
		expect(coreLinks).toEqual([
			expect.objectContaining({
				organizationId,
				citedFactId: "org",
				consolidatedFactId: "excluded",
			}),
		]);
		// Copy the source citation timestamp over the one minted by SQLite's insert trigger.
		const link = coreLinks[0]!;
		local
			.prepare(
				"UPDATE memory_fact_citations SET created_at=? WHERE organization_id=? AND cited_fact_id=? AND consolidated_fact_id=?",
			)
			.run(
				link.createdAt,
				link.organizationId,
				link.citedFactId,
				link.consolidatedFactId,
			);
		const citationRows = local
			.prepare(
				"SELECT organization_id AS organizationId, cited_fact_id AS citedFactId, consolidated_fact_id AS consolidatedFactId, created_at AS createdAt FROM memory_fact_citations",
			)
			.all();
		expect(citationRows).toEqual(coreLinks);
		const statements = [
			"SELECT * FROM memory_facts ORDER BY id",
			"SELECT * FROM memory_fact_citations ORDER BY consolidated_fact_id, cited_fact_id",
			"SELECT rowid, * FROM memory_fact_fts ORDER BY fact_id",
			"SELECT rowid, * FROM memory_fact_fts_recall ORDER BY fact_id",
		];
		const snapshot = (db: DatabaseSync) =>
			statements.map((statement) => db.prepare(statement).all());
		const expectedSnapshot = snapshot(local);
		expect(expectedSnapshot.slice(2)).toEqual(snapshot(platform).slice(2));
		const dir = await mkdtemp(join(tmpdir(), "tedix-memory-owner-"));
		onTestFinished(() => rm(dir, { recursive: true, force: true }));
		const path = join(dir, "snapshot.sqlite");
		await backup(local, path);
		local.exec("DELETE FROM memory_facts");
		expect(snapshot(local)).toEqual([[], [], [], []]);
		using restored = new DatabaseSync(path);
		expect(snapshot(restored)).toEqual(expectedSnapshot);
		expect(
			restored
				.prepare(
					"SELECT organization_id, kind, owner_id FROM memory_store_identity",
				)
				.get(),
		).toEqual({
			organization_id: organizationId,
			kind: "organization",
			owner_id: organizationId,
		});
		const restoredDb = createDbClient(createD1Facade(restored));
		// Compare permissions and result membership across engines; their ranking scales differ.
		for (const db of [source, core, restoredDb]) {
			for (const [tediId, privateId] of [
				["tedi-a", "private-a"],
				["tedi-b", "private-b"],
				[undefined, undefined],
			] as const) {
				const scope = { organizationId, tediId, now };
				const expected = [
					"org",
					"shared",
					...(privateId ? [privateId] : []),
				].sort();
				const topicFacts = await findCurrentFactsByTopicKey(
					db,
					scope,
					"storage/cobalt",
				);
				const candidates = await lexicalRecall(db, scope, "cobalt migration");
				const temporal = await temporalRecall(
					db,
					scope,
					"what changed yesterday",
				);
				for (const ids of [
					candidates.map((row) => row.factId),
					temporal.map((row) => row.factId),
					topicFacts.map((row) => row.id),
				]) {
					const facts = await hydrateRecall(db, scope, ids);
					expect(facts.map((row) => row.id).sort()).toEqual(expected);
					for (const fact of facts)
						expect(
							SearchResultSchema.parse({ factId: fact.id, score: 1, fact })
								.factId,
						).toBe(fact.id);
				}
			}
			const foreign = {
				organizationId: "fictional-other",
				tediId: "tedi-a",
				now,
			};
			expect(await lexicalRecall(db, foreign, "cobalt migration")).toEqual([]);
			expect(
				await hydrateRecall(
					db,
					foreign,
					sourceRows.map((row) => String(row.id)),
				),
			).toEqual([]);
			expect(
				await findCitationDependents(db, { organizationId }, ["org"]),
			).toEqual(["excluded"]);
			expect(await findCitationDependents(db, foreign, ["org"])).toEqual([]);
		}
	});

	it("matches canonical columns, indexes, local foreign keys and memory-local triggers/views", () => {
		const platform = createMigratedSqlite();
		databases.push(platform);
		const local = tenant();
		for (const table of memoryTables) {
			expect(
				local.prepare(`PRAGMA table_info('${table}')`).all(),
				table,
			).toEqual(platform.prepare(`PRAGMA table_info('${table}')`).all());
			const foreignKeys = (db: DatabaseSync) =>
				db
					.prepare(`PRAGMA foreign_key_list('${table}')`)
					.all()
					.filter(
						(row) => !["organizations", "tedis"].includes(String(row.table)),
					)
					.map(({ id: _id, ...row }) => row)
					.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
			expect(foreignKeys(local), table).toEqual(foreignKeys(platform));
			const indexes = (db: DatabaseSync) =>
				db
					.prepare(
						"SELECT name, sql FROM sqlite_schema WHERE type='index' AND tbl_name=? ORDER BY name",
					)
					.all(table);
			expect(indexes(local), table).toEqual(indexes(platform));
		}
		// Central wake scheduling writes to an outbox outside the memory store.
		const canonical = platform
			.prepare(
				"SELECT name, sql FROM sqlite_schema WHERE (type='trigger' AND tbl_name LIKE 'memory_%') OR (type='view' AND name LIKE 'memory_fact_%') OR (type='table' AND name IN ('memory_fact_fts','memory_fact_fts_recall')) ORDER BY name",
			)
			.all();
		// Shared Work dispatch owns these two triggers, not the memory store.
		const platformWakeTriggers = [
			"commitment_wake_outbox_memory_insert",
			"commitment_wake_outbox_memory_update",
		];
		expect(
			canonical
				.filter((row) => platformWakeTriggers.includes(String(row.name)))
				.map((row) => row.name)
				.sort(),
		).toEqual(platformWakeTriggers);
		for (const row of canonical) {
			if (platformWakeTriggers.includes(String(row.name))) {
				expect(
					local
						.prepare("SELECT name FROM sqlite_schema WHERE name=?")
						.get(row.name!),
				).toBeUndefined();
				continue;
			}
			expect(
				local
					.prepare("SELECT name, sql FROM sqlite_schema WHERE name=?")
					.get(row.name!),
				String(row.name),
			).toEqual(row);
		}
		expect(
			local
				.prepare(
					"SELECT name FROM sqlite_schema WHERE name='commitment_wake_outbox'",
				)
				.get(),
		).toBeUndefined();
		platform.exec(
			"INSERT INTO organizations(id,name,slug) VALUES ('fictional-org','Example','example')",
		);
		local.exec(
			"INSERT INTO memory_store_identity VALUES (1,'fictional-org','organization','fictional-org','2026-11-25')",
		);
		for (const db of [platform, local]) {
			db.exec(`
				INSERT INTO memory_facts(id,organization_id,content,fact_type,metadata,created_at,updated_at,valid_from)
				VALUES ('commitment','fictional-org','Review tomorrow','commitment','{"dueAt":"2026-11-26T12:00:00.000Z"}','2026-11-25','2026-11-25','2026-11-25');
				UPDATE memory_facts SET metadata='{"dueAt":"2026-11-27T12:00:00.000Z"}'
				WHERE id='commitment';
			`);
		}
		expect(
			platform
				.prepare(
					"SELECT org_id, source_kind, source_id, due_at FROM commitment_wake_outbox ORDER BY due_at",
				)
				.all(),
		).toEqual(
			["2026-11-26T12:00:00.000Z", "2026-11-27T12:00:00.000Z"].map(
				(due_at) => ({
					org_id: "fictional-org",
					source_kind: "memory",
					source_id: "commitment",
					due_at,
				}),
			),
		);
		expect(
			local.prepare("SELECT * FROM memory_facts WHERE id='commitment'").get(),
		).toEqual(
			platform
				.prepare("SELECT * FROM memory_facts WHERE id='commitment'")
				.get(),
		);
		expect(local.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	it("rejects unbound/foreign organization rows and retains local FK and governance fences", () => {
		const db = tenant();
		const insert = db.prepare(
			"INSERT INTO memory_facts(id,organization_id,content,fact_type,domain_id) VALUES (?,?,?,?,?)",
		);
		expect(() =>
			insert.run("unbound", "fictional-org", "test", "technical", null),
		).toThrow("outside this workspace");
		db.exec(
			"INSERT INTO tenant_store_identity VALUES (1,'fictional-org','fictional-workspace','2026-11-06')",
		);
		expect(() =>
			insert.run("foreign", "fictional-other", "test", "technical", null),
		).toThrow("outside this workspace");
		expect(() =>
			insert.run(
				"dangling",
				"fictional-org",
				"test",
				"technical",
				"missing-domain",
			),
		).toThrow("FOREIGN KEY constraint");
		insert.run("valid", "fictional-org", "test", "technical", null);
		expect(() =>
			db.exec(
				"UPDATE memory_facts SET organization_id='fictional-other' WHERE id='valid'",
			),
		).toThrow();
		expect(() =>
			db.exec(
				"INSERT INTO memory_entity_resolutions(id,organization_id,mention_id,entity_id,decision_id,resolution_kind,confidence,valid_from) VALUES ('forged','fictional-org','missing','missing','missing','linked',0.9,'2026-11-06')",
			),
		).toThrow("acceptance fence failed");
	});

	it("records expertise mutations under the bound domain organization", () => {
		const db = tenant();
		db.exec(
			"INSERT INTO tenant_store_identity VALUES (1,'fictional-org','fictional-workspace','2026-11-06')",
		);
		expect(() =>
			db.exec(
				"INSERT INTO tedi_expertise(id,tedi_id,domain_id) VALUES ('bad','tedi-a','missing')",
			),
		).toThrow("outside this workspace");
		db.exec(
			"INSERT INTO memory_domains(id,organization_id,name) VALUES ('domain','fictional-org','migration')",
		);
		db.exec(
			"INSERT INTO tedi_expertise(id,tedi_id,domain_id) VALUES ('expertise','tedi-a','domain')",
		);
		db.exec("UPDATE tedi_expertise SET fact_count=2 WHERE id='expertise'");
		db.exec("DELETE FROM tedi_expertise WHERE id='expertise'");
		expect(
			db
				.prepare(
					"SELECT organization_id, operation FROM graph_projection_outbox WHERE entity_kind='tedi_expertise' ORDER BY sequence",
				)
				.all(),
		).toEqual([
			{ organization_id: "fictional-org", operation: "upsert" },
			{ organization_id: "fictional-org", operation: "upsert" },
			{ organization_id: "fictional-org", operation: "delete" },
		]);
	});

	it("uses explicit plane config and never falls back to D1 for an unbound tenant plane", async () => {
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		const db = createDbClient(createD1Facade(sqlite));
		const scope = {
			organizationId: "fictional-org",
			workspaceId: "fictional-workspace",
		};
		const created = await queryMemory({ plane: "platform-d1", db }, scope, {
			operation: "createFact",
			input: {
				id: "platform",
				content: "Platform recall",
				factType: "technical",
			},
		});
		expect(created.id).toBe("platform");
		const missing = { plane: "do-local-sqlite", env: {} } as MemoryQueryConfig;
		await expect(
			queryMemory(missing, scope, {
				operation: "getFact",
				input: { factId: "platform" },
			}),
		).rejects.toThrow();
		expect(
			(
				await queryMemory({ plane: "platform-d1", db }, scope, {
					operation: "getFact",
					input: { factId: "platform" },
				})
			)?.id,
		).toBe("platform");
	});
});
