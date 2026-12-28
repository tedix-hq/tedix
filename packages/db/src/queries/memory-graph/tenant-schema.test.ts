import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../../client";
import { organizations } from "../../schema-pg/tables/access";
import { memoryFactCitations } from "../../schema-pg/tables/memory";
import { tedis } from "../../schema-pg/tables/tedis";
import { tenantStoreMigrations } from "../../tenant-store/migrations";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createMigratedPostgres } from "../../test/test-postgres";

import {
	createFact as createLocalFact,
	getFactById as getLocalFact,
} from "../tenant-memory/facts";
import { lexicalRecall } from "../tenant-memory/lexical-recall";
import { createFact } from "./facts";
import { queryOwnedMemory } from "./tenant-rpc";

function tenant(beforeMigration?: string) {
	const db = new DatabaseSync(":memory:");
	for (const [name, migration] of Object.entries(tenantStoreMigrations))
		if (!beforeMigration || name < beforeMigration) db.exec(migration);
	return db;
}

const bindOrganization =
	"INSERT INTO memory_store_identity VALUES (1,'fictional-org','organization','fictional-org','2026-11-06')";
const bindWorkspace =
	"INSERT INTO tenant_store_identity VALUES (1,'fictional-org','workspace-a','2026-11-06')";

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
	"graph_projection_outbox",
	"tedi_memory_documents",
];

describe("workspace memory migration contract", () => {
	it("backfills existing edge totals and maintains them through self-edge cascades", () => {
		const migration = "20261120155410_memory_edge_org_totals";
		using local = tenant(migration);
		local.exec(bindOrganization);
		local.exec(`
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

	it("keeps organization memory owners immutable and distinct from workspaces", () => {
		using local = tenant();
		local.exec(bindOrganization);
		expect(() =>
			local.exec(
				"INSERT INTO memory_facts(id,organization_id,content,fact_type) VALUES ('foreign','fictional-other','private','technical')",
			),
		).toThrow("outside this workspace");
		expect(() => local.exec(bindWorkspace)).toThrow("cannot become workspaces");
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
		using legacy = tenant();
		legacy.exec(bindWorkspace);
		expect(() => legacy.exec(bindOrganization)).toThrow(
			"silently reclassified",
		);
	});

	it("serves organization-only Postgres memory and rejects unsupported scoped fallback", async () => {
		const { db, engine, close } = await createMigratedPostgres();
		onTestFinished(close);
		await engine.exec(
			"insert into organizations(id,name,slug) values ('fictional-org','Fictional','fictional');insert into tedis(id,name,slug,organization_id) values ('tedi-a','Tedi','tedi-a','fictional-org')",
		);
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
		const request = {
			operation: "getFact",
			input: { factId: "org-owned" },
		} as const;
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
					request,
				)
			)?.tediId,
		).toBe("tedi-a");
		for (const scoped of [
			{ ...owner, kind: "workspace", workspaceId: "workspace-a" },
			{ ...owner, kind: "personal", principalId: "principal-a" },
		] as const)
			await expect(
				queryOwnedMemory(config, scoped, access, request),
			).rejects.toThrow("owner-partitioned store");
	});

	it("restores copied facts, citation history and private recall for one owner", async () => {
		using local = tenant();
		local.exec(bindOrganization);
		const organizationId = "fictional-org";
		const now = "2026-11-08T12:00:00.000Z";
		const target = createDbClient(createD1Facade(local));
		const { db: core, close } = await createMigratedPostgres();
		onTestFinished(close);
		await core.insert(organizations).values({
			id: organizationId,
			slug: organizationId,
			name: "Fictional org",
		});
		await core.insert(tedis).values({
			runtimeProfileId: "fixture-runtime",
			id: "tedi-a",
			organizationId,
			slug: "tedi-a",
			name: "Tedi A",
		});
		const input = {
			organizationId,
			tediId: "tedi-a",
			content: "Cobalt migration decision",
			factType: "decision",
			reviewStatus: "confirmed",
			usePolicy: "can_use_as_evidence",
			validFrom: "2026-11-07T10:00:00.000Z",
			createdAt: "2026-11-07T10:00:00.000Z",
			updatedAt: "2026-11-07T10:00:00.000Z",
		} as const;
		const facts = [
			await createFact(core, {
				...input,
				id: "source",
				visibility: "org",
				memoryScope: "org",
			}),
			await createFact(core, {
				...input,
				id: "summary",
				visibility: "private",
				memoryScope: "tedi",
				source: "consolidation://observation",
				metadata: {
					consolidation: { evidence: { sources: [{ id: "source" }] } },
				},
			}),
		];
		for (const fact of facts) await createLocalFact(target, fact);

		const coreLinks = await core.select().from(memoryFactCitations);
		expect(coreLinks).toHaveLength(1);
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
		const dir = await mkdtemp(join(tmpdir(), "tedix-memory-owner-"));
		onTestFinished(() => rm(dir, { recursive: true, force: true }));
		const path = join(dir, "snapshot.sqlite");
		await backup(local, path);
		using restored = new DatabaseSync(path);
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
		for (const fact of facts) {
			expect(
				await getLocalFact(restoredDb, { organizationId }, fact.id),
			).toEqual(fact);
		}
		const citationRows = restored
			.prepare(
				`SELECT organization_id AS organizationId, cited_fact_id AS citedFactId,
				        consolidated_fact_id AS consolidatedFactId, created_at AS createdAt
				 FROM memory_fact_citations`,
			)
			.all();
		expect(citationRows).toEqual(coreLinks);
		for (const [tediId, expected] of [
			["tedi-a", ["source", "summary"]],
			["tedi-b", ["source"]],
		] as const) {
			const candidates = await lexicalRecall(
				restoredDb,
				{ organizationId, tediId, now },
				"cobalt migration",
			);
			expect(candidates.map((row) => row.factId).sort()).toEqual(expected);
		}
	});

	it("matches canonical columns, indexes, local foreign keys and memory-local triggers/views", () => {
		const platform = createMigratedSqlite();
		using local = tenant();
		for (const table of memoryTables) {
			expect(
				local.prepare(`PRAGMA table_info('${table}')`).all(),
				table,
			).toEqual(platform.prepare(`PRAGMA table_info('${table}')`).all());
			const foreignKeys = (db: DatabaseSync) =>
				db
					.prepare(`PRAGMA foreign_key_list('${table}')`)
					.all()
					.map(({ id: _id, ...row }) => row)
					.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
			expect(foreignKeys(local), table).toEqual(
				foreignKeys(platform).filter(
					(row) => !["organizations", "tedis"].includes(String(row.table)),
				),
			);
			const indexes = (db: DatabaseSync) =>
				db
					.prepare(
						"SELECT name, sql FROM sqlite_schema WHERE type='index' AND tbl_name=? ORDER BY name",
					)
					.all(table);
			expect(indexes(local), table).toEqual(indexes(platform));
		}
		// Central wake scheduling writes to an outbox outside the memory store.
		const memoryObjects = platform
			.prepare(
				`SELECT name, sql FROM sqlite_schema
				 WHERE (type='trigger' AND tbl_name LIKE 'memory_%' AND name NOT GLOB 'commitment_wake_outbox_*')
				    OR (type='view' AND name LIKE 'memory_fact_%')
				    OR (type='table' AND name IN ('memory_fact_fts','memory_fact_fts_recall'))`,
			)
			.all();
		const object = local.prepare(
			"SELECT name, sql FROM sqlite_schema WHERE name=?",
		);
		for (const row of memoryObjects) {
			expect(object.get(row.name!), String(row.name)).toEqual(row);
		}
		expect(
			local
				.prepare(
					"SELECT name FROM sqlite_schema WHERE name GLOB 'commitment_wake_outbox*'",
				)
				.all(),
		).toEqual([]);

		platform.exec(
			"INSERT INTO organizations(id,name,slug) VALUES ('fictional-org','Example','example')",
		);
		local.exec(bindOrganization);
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
	});

	it("rejects unbound/foreign organization rows and retains local FK and governance fences", () => {
		using db = tenant();
		const insert = db.prepare(
			"INSERT INTO memory_facts(id,organization_id,content,fact_type,domain_id) VALUES (?,?,?,?,?)",
		);
		expect(() =>
			insert.run("unbound", "fictional-org", "test", "technical", null),
		).toThrow("outside this workspace");
		db.exec(bindWorkspace);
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
		using db = tenant();
		db.exec(bindWorkspace);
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
});
