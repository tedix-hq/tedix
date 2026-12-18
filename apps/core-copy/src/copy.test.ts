import { describe, expect, test } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import type { PgQuery } from "../../../scripts/db/core-copy.ts";
import {
	applySchema,
	deltaTable,
	startDelta,
	copyTable,
	copyStatus,
	verifyTable,
	type CopyPorts,
} from "./copy.ts";
import {
	readRestoreUniquesReceipt,
	recordRestoreUniquesNotice,
} from "./migration-receipt.ts";
import { manageCaptureTriggers } from "./capture.ts";
import { replayChanges } from "./replay.ts";
import { ProgressStore } from "./store.ts";
import {
	buildCoreCopyPlan,
	coreCopyPlanSource,
} from "../scripts/generate-plan.ts";
import {
	apiMigrationManifest,
	apiMigrationSource,
	coreCopyMigrationSource,
} from "../scripts/generate-migrations.ts";
import { CORE_COPY_MIGRATIONS } from "./migrations.generated.ts";
import { backfillMemoryRecallVector } from "./memory-recall-backfill.ts";
import {
	ACTIVE_DDL_QUERY_PATTERN,
	inspectSchemaRolloutLock,
	parseSchemaLockReleaseBody,
	releaseSchemaRolloutLock,
	SCHEMA_LOCK_NAME,
	withSchemaRolloutLock,
} from "../../../scripts/db/pg-migrations/lock.ts";
import { RolloutError } from "../../../scripts/db/pg-migrations/errors.ts";
import {
	API_KEY_JSONB_GUARDS_MIGRATION,
	DEFERRED_BUNDLED_MIGRATIONS,
	MEMORY_RECALL_VECTOR_MIGRATION,
	parseSchemaRequestBody,
	RESTORE_TASK_AND_CATALOG_UNIQUES_MIGRATION,
} from "./schema-rollout.ts";
import {
	classifyStatement,
	migrationSha256,
} from "../../../scripts/db/pg-migrations/statements.ts";

const noWait = () => Promise.resolve();

function pgliteQuery(
	engine: PGlite,
	options?: Parameters<PGlite["exec"]>[1],
): PgQuery {
	return async (sql, params) => {
		if (params.length === 0) {
			// Simple protocol like postgres.js sql.unsafe(text): accepts chunks
			// holding several statements and keeps one session's transaction
			// state across BEGIN/COMMIT migration files.
			const results = await engine.exec(sql, options);
			const last = results[results.length - 1];
			return { rows: (last?.rows ?? []) as Record<string, unknown>[] };
		}
		const result = await engine.query(sql, params as never[]);
		return { rows: result.rows as Record<string, unknown>[] };
	};
}

async function withPg(run: (engine: PGlite) => Promise<void>, trgm = false) {
	const engine = new PGlite(trgm ? { extensions: { pg_trgm } } : undefined);
	try {
		await run(engine);
	} finally {
		await engine.close();
	}
}

/** Ledger names in order, or null when the ledger table was never created. */
async function ledger(engine: PGlite) {
	const table = await engine.query<{ t: string | null }>(
		"SELECT to_regclass('core_copy_migrations')::text AS t",
	);
	if (table.rows[0]?.t === null) return null;
	const rows = await engine.query<{ name: string }>(
		"SELECT name FROM core_copy_migrations ORDER BY name",
	);
	return rows.rows.map(({ name }) => name);
}

async function rows(engine: PGlite, sql: string) {
	return (await engine.query<Record<string, unknown>>(sql)).rows;
}

/** A query port whose rows for SQL containing `match` pass through `edit`. */
function editRows(
	query: PgQuery,
	match: string,
	edit: (rows: Record<string, unknown>[]) => void,
): PgQuery {
	return async (sql, params) => {
		const result = await query(sql, params);
		if (sql.includes(match)) edit(result.rows);
		return result;
	};
}

function lockTimeout() {
	return Object.assign(new Error("canceling statement due to lock timeout"), {
		code: "55P03",
	});
}

/** organizations: 12 plan columns, two json kinds, one bigint. */
function seedSource(rowCount: number) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`CREATE TABLE organizations (
		id TEXT PRIMARY KEY, name TEXT, slug TEXT, type TEXT, descope_tenant_id TEXT,
		logo_url TEXT, description TEXT, apps_count INTEGER, features TEXT,
		metadata TEXT, created_at TEXT, updated_at TEXT
	)`);
	sqlite
		.prepare(`INSERT INTO organizations
			WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
			SELECT 'org-' || i, 'Org ' || i, 'org-' || i, 'team', 'tenant-' || i, NULL,
				'description ' || i, i, '{"plan":"pro","seat":' || (i % 7) || '}',
				'{"source":"test"}', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'
			FROM n`)
		.run(rowCount);
	return sqlite;
}

/** Copy ports from a seeded D1 source into a Postgres organizations table. */
async function copyPorts(
	sqlite: DatabaseSync,
	engine: PGlite,
	failOnPrepare?: number,
): Promise<CopyPorts & { store: ProgressStore }> {
	await engine.exec(`CREATE TABLE organizations (
		id text PRIMARY KEY, name text, slug text, type text, descope_tenant_id text,
		logo_url text, description text, apps_count bigint, features jsonb,
		metadata jsonb, created_at text, updated_at text
	)`);
	let prepares = 0;
	const db = createD1Facade(sqlite, {
		onPrepare: () => {
			prepares += 1;
			if (prepares === failOnPrepare)
				throw new Error("D1_ERROR: D1 database is overloaded");
		},
	});
	return {
		readD1: async (sql, params) => {
			const statement = db.prepare(sql).bind(...params);
			return (await statement.all()).results as Record<string, unknown>[];
		},
		query: pgliteQuery(engine),
		store: memoryStore(),
		wait: noWait,
	};
}

function memoryStore() {
	const map = new Map<string, string>();
	return new ProgressStore({
		get: async (key) => map.get(key) ?? null,
		put: async (key, value) => {
			map.set(key, value);
		},
	});
}

async function organizationCount(engine: PGlite) {
	return (await rows(engine, "SELECT count(*)::int AS n FROM organizations"))[0]
		?.n;
}

async function organizationName(engine: PGlite, id: string) {
	return (
		await engine.query("SELECT name FROM organizations WHERE id = $1", [id])
	).rows[0] as { name: string } | undefined;
}

const DELEGATION_ROOT_MIGRATION =
	"20261129113000_work_items_delegation_root_index";
const AUDIT_POLL_MIGRATION = "20261129095736_audit-delivery-outbox-poll-order";
const TITLE_TRGM_MIGRATION = "20261129113642_work-items-title-trgm";
const MIXED_MIGRATION = "20261129062012_work_items_delegation_root_index";
const DROP_TABLES_MIGRATION =
	"20261129124101_drop_approval_simulation_dependency_tables";
const REVIEW_POLICY_MIGRATION = "20261130172210_work_review_policy";
const CATALOG_SEARCH_DROP_MIGRATION =
	"20261210200213_drop-superseded-catalog-search-indexes";
const ARCHIVE_VIEW_MIGRATION = "20261209093906_archive-lake-work-completions";
const INSPECTIONS_MIGRATION = "20261129162021_work_attempt_inspections";
const AUDIT_POLL_INDEX =
	'CREATE INDEX "idx_audit_delivery_outbox_timestamp_id"';
const DELEGATION_ROOT_INDEX =
	'CREATE INDEX "idx_work_items_delegation_root" ON "work_items" ("org_id","delegation_root_id") WHERE "delegation_root_id" IS NOT NULL';

function migrationsNamed(name: string) {
	return CORE_COPY_MIGRATIONS.filter((migration) => migration.name === name);
}

async function rolloutTables(engine: PGlite) {
	await engine.exec(`CREATE TABLE work_items (
		org_id text, delegation_root_id text, title text
	);
	CREATE TABLE audit_delivery_outbox ("timestamp" timestamptz, id text);
	CREATE TABLE organizations (id text PRIMARY KEY);
	CREATE INDEX idx_survives ON organizations (id);`);
}

describe("core-copy worker", () => {
	test("generated plan and migrations match the source schemas", async () => {
		const read = (path: string | URL) =>
			readFileSync(path instanceof URL ? fileURLToPath(path) : path, "utf8");
		expect(coreCopyPlanSource(await buildCoreCopyPlan())).toBe(
			read(new URL("./plan.generated.ts", import.meta.url)),
		);
		expect(coreCopyMigrationSource()).toBe(
			read(new URL("./migrations.generated.ts", import.meta.url)),
		);
		expect(apiMigrationSource()).toBe(read(apiMigrationManifest));
	});

	test("POST /schema request parser fails closed on malformed JSON, null, and invalid shapes", () => {
		expect(parseSchemaRequestBody("")).toEqual({ mode: "ordinary" });
		for (const { mode, ...body } of [
			{ mode: "scoped", only: [AUDIT_POLL_MIGRATION] },
			{ mode: "ordinary", allowDeferred: [MIXED_MIGRATION] },
			{ mode: "ordinary", deferredOnly: [MIXED_MIGRATION] },
			{ mode: "ordinary", regularOnly: true },
		]) {
			expect(parseSchemaRequestBody(JSON.stringify(body))).toEqual({
				mode,
				...body,
			});
		}
		for (const raw of [
			"null",
			"{bad json",
			"[]",
			...[
				{ only: [] },
				{ only: [AUDIT_POLL_MIGRATION, AUDIT_POLL_MIGRATION] },
				{ only: [AUDIT_POLL_MIGRATION], extra: true },
				{ only: [AUDIT_POLL_MIGRATION], allowDeferred: [MIXED_MIGRATION] },
				{ regularOnly: false },
				{ regularOnly: true, only: [AUDIT_POLL_MIGRATION] },
			].map((body) => JSON.stringify(body)),
		]) {
			expect(() => parseSchemaRequestBody(raw)).toThrow(
				expect.objectContaining({ status: 400 }),
			);
		}
	});

	test("deferred drops wait for every regular migration and explicit authorization", async () => {
		await withPg(async (engine) => {
			const query = pgliteQuery(engine);
			const deferred = { deferredOnly: [DROP_TABLES_MIGRATION] };
			// A deferred drop never runs ahead of a pending regular migration.
			await expect(applySchema(query, deferred)).rejects.toThrow(
				/regular migration\(s\) are pending/,
			);
			await expect(applySchema(query)).rejects.toThrow(
				/deferred bundled migration\(s\) are pending/,
			);
			await expect(
				applySchema(query, { allowDeferred: [MIXED_MIGRATION] }),
			).rejects.toThrow(DROP_TABLES_MIGRATION);
			await expect(
				applySchema(query, {
					regularOnly: true,
					allowDeferred: [MIXED_MIGRATION],
				}),
			).rejects.toThrow(/cannot be combined/);
			// Zero DDL ran from migrations: the ledger exists only for inspection.
			expect(await ledger(engine)).toEqual([]);

			// Production made this view by hand with the reader's grants; keep it.
			await engine.exec(`CREATE SCHEMA archive_lake;
				CREATE VIEW archive_lake.work_completions AS SELECT 'hand-made'::text AS marker;`);
			const result = await applySchema(query, { regularOnly: true });
			const held = CORE_COPY_MIGRATIONS.map(({ name }) => name).filter(
				(name) => name in DEFERRED_BUNDLED_MIGRATIONS,
			);
			expect(result.deferredPending).toEqual(held);
			expect(result.applied).toContain(ARCHIVE_VIEW_MIGRATION);
			expect(
				await rows(engine, "SELECT * FROM archive_lake.work_completions"),
			).toEqual([{ marker: "hand-made" }]);
			expect(await ledger(engine)).toHaveLength(
				CORE_COPY_MIGRATIONS.length - held.length,
			);
			expect(await applySchema(query, { regularOnly: true })).toMatchObject({
				applied: [],
				deferredPending: held,
			});

			const table =
				"SELECT to_regclass('tedi_approval_simulations')::text AS name";
			expect(await rows(engine, table)).toEqual([
				{ name: "tedi_approval_simulations" },
			]);
			expect((await applySchema(query, deferred)).applied).toEqual([
				DROP_TABLES_MIGRATION,
			]);
			expect(await rows(engine, table)).toEqual([{ name: null }]);
			await expect(applySchema(query, deferred)).rejects.toThrow(/not pending/);
			await expect(applySchema(query)).rejects.toThrow(
				CATALOG_SEARCH_DROP_MIGRATION,
			);

			const rest = await applySchema(query, {
				allowDeferred: Object.keys(DEFERRED_BUNDLED_MIGRATIONS),
			});
			expect(rest.applied).toHaveLength(held.length - 1);
			expect(await applySchema(query)).toMatchObject({
				applied: [],
				alreadyApplied: CORE_COPY_MIGRATIONS.length,
			});
			expect(await ledger(engine)).toHaveLength(CORE_COPY_MIGRATIONS.length);
		}, true);
	}, 120_000);

	test("restore-uniques receipt combines the exact ledger entry with apply notices", async () => {
		await withPg(async (engine) => {
			await engine.exec(`
				CREATE SCHEMA catalog;
				CREATE TABLE catalog.app_catalog (id text, slug text, created_at text);
				CREATE TABLE apps (catalog_app_id text);
				CREATE TABLE mcp_tasks (
					id text PRIMARY KEY, task_id text, org_id text, app_id text, subject_user_id text,
					status text, created_at text, updated_at text, expires_at text
				);
				INSERT INTO mcp_tasks VALUES
					('keeper', 'task', 'one', 'app', NULL, 'working', '2025-01-03', '2025-01-03', NULL),
					('stale', 'task', 'one', 'app', NULL, 'working', '2025-01-02', '2025-01-02', NULL),
					('other', 'task', 'two', 'app', NULL, 'working', '2025-01-01', '2025-01-01', NULL);
				CREATE TABLE core_copy_migrations (
					name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
				);
				INSERT INTO core_copy_migrations (name) VALUES ('another_migration');
			`);
			const [migration] = migrationsNamed(
				RESTORE_TASK_AND_CATALOG_UNIQUES_MIGRATION,
			) as [(typeof CORE_COPY_MIGRATIONS)[number]];
			const counts = {};
			const query = pgliteQuery(engine, {
				onNotice: (notice) =>
					recordRestoreUniquesNotice(counts, notice.message),
			});
			expect(await readRestoreUniquesReceipt(query)).toMatchObject({
				outcome: "not_recorded",
			});
			await applySchema(query, {
				migrations: [migration],
				deferredOnly: [migration.name],
			});
			const receipt = await readRestoreUniquesReceipt(query, counts);
			expect(receipt).toEqual({
				migration: migration.name,
				reviewedSqlSha256: migrationSha256(migration.sql),
				outcome: "applied",
				appliedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
				applyCounts: {
					taskDuplicateGroups: 1,
					taskExtraRows: 2,
					taskConflictingGroups: 1,
					catalogDuplicateGroups: 0,
					catalogExtraRows: 0,
					catalogConflictingGroups: 0,
					taskDeletedRows: 1,
					taskRekeyedRows: 1,
				},
			});
			expect(await readRestoreUniquesReceipt(query)).toEqual({
				...receipt,
				applyCounts: null,
			});
		});
	});

	test("API-key JSONB guard repairs spill and validates after an interrupted rollout", async () => {
		await withPg(async (engine) => {
			await engine.exec(`
				CREATE TABLE api_keys (id text PRIMARY KEY, metadata jsonb, scopes jsonb, ip_allowlist jsonb);
				INSERT INTO api_keys (id, metadata) VALUES
					('spill', jsonb_build_object('0', repeat('x', 17000))),
					('notes', jsonb_build_object('notes', repeat('x', 17000)));
			`);
			const query = pgliteQuery(engine);
			const rollout = () =>
				applySchema(query, {
					deferredOnly: [API_KEY_JSONB_GUARDS_MIGRATION],
					migrations: migrationsNamed(API_KEY_JSONB_GUARDS_MIGRATION),
				});
			const validated = () =>
				rows(
					engine,
					"SELECT convalidated FROM pg_constraint WHERE conname = 'api_keys_jsonb_guard'",
				);
			await expect(rollout()).rejects.toThrow(/violated by some row/);
			expect(await validated()).toEqual([{ convalidated: false }]);
			expect(await ledger(engine)).toEqual([]);
			expect(
				await rows(
					engine,
					"SELECT id, octet_length(metadata::text) AS bytes FROM api_keys ORDER BY id",
				),
			).toEqual([
				{ id: "notes", bytes: 17013 },
				{ id: "spill", bytes: 2 },
			]);
			await engine.exec(
				`UPDATE api_keys SET metadata = '{"notes":"keep"}' WHERE id = 'notes'`,
			);
			await expect(rollout()).resolves.toMatchObject({
				applied: [API_KEY_JSONB_GUARDS_MIGRATION],
			});
			expect(await validated()).toEqual([{ convalidated: true }]);
			for (const metadata of [
				`'"{}"'`,
				"jsonb_build_object('notes', repeat('x', 17000))",
			]) {
				await expect(
					engine.query(
						`UPDATE api_keys SET metadata = ${metadata} WHERE id = 'notes'`,
					),
				).rejects.toMatchObject({
					code: "23514",
					constraint: "api_keys_jsonb_guard",
				});
			}
		});
	});

	test("reviewed plain columns apply once and refuse a differing live column", async () => {
		await withPg(async (engine) => {
			const query = pgliteQuery(engine);
			const only = [REVIEW_POLICY_MIGRATION];
			await engine.exec(`CREATE TABLE work_items (id text PRIMARY KEY);
				INSERT INTO work_items VALUES ('a');
				ALTER TABLE work_items ADD COLUMN review_round bigint DEFAULT 1 NOT NULL`);
			await expect(applySchema(query, { only })).rejects.toThrow(
				/addColumn public.work_items.review_round differs/,
			);
			await engine.exec(
				"ALTER TABLE work_items DROP COLUMN review_round, DROP COLUMN review_policy, DROP COLUMN handed_in_at, DROP COLUMN handed_in_attempt_id, DROP COLUMN review_due_at, DROP COLUMN review_work_item_id, DROP COLUMN review_of_work_item_id",
			);
			expect((await applySchema(query, { only })).applied).toEqual(only);
			expect(
				await rows(
					engine,
					"SELECT review_policy, review_round::int AS round FROM work_items",
				),
			).toEqual([{ review_policy: "check", round: 0 }]);
			expect((await applySchema(query, { only })).alreadyApplied).toBe(1);
		});
	});

	test("reviewed recall vector rollout validates assets and backfills one bounded page", async () => {
		await withPg(async (engine) => {
			const query = pgliteQuery(engine);
			const only = [MEMORY_RECALL_VECTOR_MIGRATION];
			await engine.exec(`CREATE TABLE memory_facts (id text PRIMARY KEY, summary text, content text NOT NULL);
				INSERT INTO memory_facts VALUES ('a', 'Blue', 'vessel'), ('b', NULL, 'orchard');
				ALTER TABLE memory_facts ADD COLUMN recall_vector tsvector DEFAULT ''::tsvector`);
			await expect(applySchema(query, { only })).rejects.toThrow(
				/addColumn public.memory_facts.recall_vector differs/,
			);
			await engine.exec("ALTER TABLE memory_facts DROP COLUMN recall_vector");

			expect((await applySchema(query, { only })).applied).toEqual(only);
			// One row per page until no row is left without a vector.
			for (const [after, updated, nextAfter] of [
				[null, 1, "a"],
				["a", 1, "b"],
				[null, 0, null],
			] as const) {
				expect(await backfillMemoryRecallVector(query, 1, after)).toEqual({
					updated,
					nextAfter,
				});
			}
			await engine.exec(`UPDATE memory_facts SET content = 'cargo' WHERE id = 'a';
				INSERT INTO memory_facts (id, content) VALUES ('c', 'canal')`);
			expect(
				await rows(
					engine,
					"SELECT id, recall_vector::text AS vector FROM memory_facts ORDER BY id",
				),
			).toEqual([
				{ id: "a", vector: "'blue':1 'cargo':2" },
				{ id: "b", vector: "'orchard':1" },
				{ id: "c", vector: "'canal':1" },
			]);

			expect((await applySchema(query, { only })).alreadyApplied).toBe(1);
			await engine.exec(`ALTER TABLE memory_facts DISABLE TRIGGER memory_facts_set_recall_vector;
				INSERT INTO memory_facts (id, content) VALUES ('e', 'elm'), ('d', 'dune')`);
			await expect(
				backfillMemoryRecallVector(query, 2, "c"),
			).rejects.toMatchObject({
				status: 500,
				message: "The recall vector trigger did not populate row d",
			});
			await expect(applySchema(query, { only })).rejects.toThrow(
				/trigger .* differs/,
			);
			await engine.exec(`ALTER TABLE memory_facts ENABLE TRIGGER memory_facts_set_recall_vector;
				ALTER FUNCTION set_memory_fact_recall_vector() SECURITY DEFINER`);
			await expect(applySchema(query, { only })).rejects.toThrow(
				/function .* differs/,
			);
		});
	});

	test("scoped inspections enforce the organization boundary while destructive migrations stay pending", async () => {
		await withPg(async (engine) => {
			await engine.exec(`
				CREATE TABLE organizations (id text PRIMARY KEY);
				CREATE TABLE work_items (org_id text, id text, PRIMARY KEY (org_id, id));
				CREATE TABLE tedi_approval_simulations (id text PRIMARY KEY);
				INSERT INTO organizations VALUES ('org-a'), ('org-b');
				INSERT INTO work_items VALUES ('org-a', 'work-1');
				INSERT INTO tedi_approval_simulations VALUES ('keep');
			`);
			const query = pgliteQuery(engine);
			const only = [INSPECTIONS_MIGRATION];
			expect((await applySchema(query, { only })).applied).toEqual(only);
			expect(
				await rows(engine, "SELECT id FROM tedi_approval_simulations"),
			).toEqual([{ id: "keep" }]);
			expect(await ledger(engine)).toEqual(only);
			const insertInspection = (org: string) =>
				engine.query(
					`INSERT INTO work_attempt_inspections (
						id, org_id, work_item_id, attempt_id, executor_id, operation, client_request_id, created_at, expires_at
					) VALUES ('inspection', $1, 'work-1', 'attempt', 'executor', 'read', 'request', '', '')`,
					[org],
				);
			await expect(insertInspection("org-b")).rejects.toMatchObject({
				code: "23503",
				constraint: "fk_work_attempt_inspection_item_org",
			});
			await insertInspection("org-a");
			expect((await applySchema(query, { only })).alreadyApplied).toBe(1);
			await engine.exec(
				"ALTER TABLE work_attempt_inspections DROP CONSTRAINT fk_work_attempt_inspection_item_org",
			);
			await expect(applySchema(query, { only })).rejects.toThrow(
				/foreign key fk_work_attempt_inspection_item_org .* is absent/,
			);
		});
	});

	test("scoped apply fails closed on a pre-existing different table or index without dropping it", async () => {
		await withPg(async (engine) => {
			await rolloutTables(engine);
			await engine.exec(`CREATE TABLE work_attempt_inspections (id text PRIMARY KEY, org_id text);
				INSERT INTO work_attempt_inspections VALUES ('keep', 'org-1');
				CREATE INDEX "idx_work_items_delegation_root" ON "work_items" ("org_id");`);
			const query = pgliteQuery(engine);
			await expect(
				applySchema(query, { only: [INSPECTIONS_MIGRATION] }),
			).rejects.toThrow(/exists with different columns/);
			await expect(
				applySchema(query, { only: [DELEGATION_ROOT_MIGRATION] }),
			).rejects.toThrow(/different definition/);
			expect(
				await rows(engine, "SELECT id FROM work_attempt_inspections"),
			).toEqual([{ id: "keep" }]);
			const kept = await rows(
				engine,
				"SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_work_items_delegation_root'",
			);
			expect(kept).toHaveLength(1);
			expect(String(kept[0]!.indexdef)).toContain("(org_id)");
			expect(await ledger(engine)).toEqual([]);
		}, true);
	});

	test("scoped classifier still refuses drops, other ALTER forms and foreign keys on tables it did not create", async () => {
		for (const statement of [
			`DROP TABLE "tedi_approval_simulations";`,
			`ALTER TABLE "a" ADD COLUMN "b" integer;`,
			`ALTER TABLE "a" ADD COLUMN "b" text DEFAULT now();`,
			`ALTER TABLE "a" ADD COLUMN "b" text; DROP TABLE "c";`,
			`CREATE TABLE IF NOT EXISTS "a" ("id" text);`,
			`CREATE TABLE "a" ("id" text) INHERITS ("b");`,
		]) {
			expect(classifyStatement(statement).kind).toBe("other");
		}
		await withPg(async (engine) => {
			const name = "20261129999999_reviewed_drop";
			const reviewed = (sql: string, statement: Record<string, unknown>) =>
				applySchema(pgliteQuery(engine), {
					only: [name],
					migrations: [{ name, sql }],
					reviewedMigrations: {
						[name]: {
							name,
							sha256: migrationSha256(sql),
							statements: [{ schema: "public", ...statement } as never],
						},
					},
				});
			await expect(
				reviewed(`DROP TABLE "organizations";`, {
					kind: "table",
					name: "organizations",
					columns: [],
					primaryKey: { name: "organizations_pkey", columns: ["id"] },
				}),
			).rejects.toThrow(/not additive/);
			await expect(
				reviewed(
					`ALTER TABLE "work_items" ADD CONSTRAINT "fk_x" FOREIGN KEY ("org_id") REFERENCES "organizations"("id");`,
					{
						kind: "foreignKey",
						table: "work_items",
						name: "fk_x",
						expectedDef: "FOREIGN KEY (org_id) REFERENCES organizations(id)",
					},
				),
			).rejects.toThrow(/does not create/);
			expect(await ledger(engine)).toBeNull();
		}, true);
	});

	test("scoped apply creates and preserves reviewed indexes, then detects catalog drift", async () => {
		await withPg(async (engine) => {
			await rolloutTables(engine);
			await engine.exec(DELEGATION_ROOT_INDEX);
			const query = pgliteQuery(engine);
			const only = [
				AUDIT_POLL_MIGRATION,
				DELEGATION_ROOT_MIGRATION,
				TITLE_TRGM_MIGRATION,
			];
			const first = await applySchema(query, { only });
			expect(first.applied).toEqual(only);
			expect(
				first.migrations.flatMap(({ statements }) =>
					statements.map(({ outcome }) => outcome),
				),
			).toEqual(["created", "preserved", "created", "created"]);
			expect(await ledger(engine)).toEqual(only);
			expect(await applySchema(query, { only })).toMatchObject({
				applied: [],
				alreadyApplied: 3,
			});

			const wrongVersion = editRows(query, "FROM pg_extension", (rows) => {
				rows[0]!.version = "1.5";
			});
			await expect(
				applySchema(wrongVersion, { only: [TITLE_TRGM_MIGRATION] }),
			).rejects.toThrow(/approved identity\/version/);

			await engine.exec("DROP INDEX idx_work_items_title_trgm");
			await expect(
				applySchema(query, { only: [TITLE_TRGM_MIGRATION] }),
			).rejects.toThrow(/is absent/);
		}, true);
	});

	test("scoped apply refuses unreviewed migrations and digest mismatches before any DDL", async () => {
		await withPg(async (engine) => {
			await rolloutTables(engine);
			const query = pgliteQuery(engine);
			await expect(
				applySchema(query, { only: ["20269999999999_not_a_migration"] }),
			).rejects.toThrow(/no certified migration/);
			// Deferred mixed migration is refused before any DDL.
			await expect(
				applySchema(query, { only: [AUDIT_POLL_MIGRATION, MIXED_MIGRATION] }),
			).rejects.toThrow(/not in the reviewed additive allowlist/);
			// Even a pure CREATE INDEX migration outside the allowlist is refused.
			const unreviewedName = "20261129120000_unreviewed_index";
			await expect(
				applySchema(query, {
					only: [unreviewedName],
					migrations: [
						...CORE_COPY_MIGRATIONS,
						{
							name: unreviewedName,
							sql: `CREATE INDEX "idx_unreviewed" ON "work_items" ("org_id");`,
						},
					],
				}),
			).rejects.toThrow(/not in the reviewed additive allowlist/);
			// Tampered SQL for a reviewed migration fails closed on digest mismatch.
			await expect(
				applySchema(query, {
					only: [AUDIT_POLL_MIGRATION],
					migrations: CORE_COPY_MIGRATIONS.map((m) =>
						m.name === AUDIT_POLL_MIGRATION ? { ...m, sql: `${m.sql}\n` } : m,
					),
				}),
			).rejects.toThrow(/digest mismatch/);
			// Nothing ran: no ledger, no new index, nothing dropped.
			expect(await ledger(engine)).toBeNull();
			expect(
				(
					await rows(
						engine,
						"SELECT indexname FROM pg_indexes WHERE indexname IN ('idx_audit_delivery_outbox_timestamp_id', 'idx_survives')",
					)
				).map(({ indexname }) => indexname),
			).toEqual(["idx_survives"]);
		}, true);
	});

	test("scoped apply leaves wrong, unusable, building, or unowned indexes unledgered", async () => {
		await withPg(async (engine) => {
			await rolloutTables(engine);
			await engine.exec(`
				${DELEGATION_ROOT_INDEX};
				CREATE EXTENSION pg_trgm;
				CREATE INDEX idx_work_items_title_trgm ON work_items USING gin (
					translate(title, 'abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') gin_trgm_ops
				);
			`);
			const query = pgliteQuery(engine);
			const only = [TITLE_TRGM_MIGRATION];
			await expect(applySchema(query, { only })).rejects.toThrow(
				/different definition/,
			);
			const delegation = { only: [DELEGATION_ROOT_MIGRATION] };
			const unusableIndex = editRows(query, "FROM pg_index i", (rows) => {
				rows[0]!.valid = false;
			});
			await expect(applySchema(unusableIndex, delegation)).rejects.toThrow(
				/not usable/,
			);
			const activeBuild: PgQuery = (sql, params) =>
				sql.includes("FROM pg_stat_progress_create_index")
					? Promise.resolve({ rows: [{ phase: "building index" }] })
					: query(sql, params);
			await expect(applySchema(activeBuild, delegation)).rejects.toThrow(
				/already in progress/,
			);
			expect(await ledger(engine)).toEqual([]);

			await engine.exec("DROP INDEX idx_work_items_title_trgm");
			await applySchema(query, { only });
			const unownedOpclass = editRows(query, "FROM pg_index i", (rows) => {
				(rows[0]!.keys as { extension: string | null }[])[0]!.extension = null;
			});
			await expect(applySchema(unownedOpclass, { only })).rejects.toThrow(
				/opclass\/ownership mismatch/,
			);
		}, true);
	});

	test("one lease serializes ordinary and scoped rollouts, retries lock waits, and survives expiry while DDL runs", async () => {
		await withPg(async (engine) => {
			await rolloutTables(engine);
			const baseQuery = pgliteQuery(engine);
			// While an ordinary lock is held, a scoped call fails closed with 409.
			await withSchemaRolloutLock(baseQuery, "ordinary", async () => {
				await expect(
					applySchema(baseQuery, { only: [AUDIT_POLL_MIGRATION] }),
				).rejects.toThrow(/holds the lease/);
			});

			const ddlStarted = Promise.withResolvers<void>();
			const ddlGate = Promise.withResolvers<void>();
			let failOnce = true;
			const firstRun = applySchema(
				async (sql, params) => {
					if (sql.includes(AUDIT_POLL_INDEX)) {
						// The first attempt hits a lock wait; the retry runs long.
						if (failOnce) {
							failOnce = false;
							throw lockTimeout();
						}
						ddlStarted.resolve();
						await ddlGate.promise;
					}
					return baseQuery(sql, params);
				},
				{ only: [AUDIT_POLL_MIGRATION], leaseTtlMs: 1_000, wait: noWait },
			);
			await ddlStarted.promise;

			// Elapsed time passes the lease expiry while the first DDL is in flight.
			await engine.query(
				`UPDATE core_copy_schema_locks
				SET expires_at = now() - interval '10 minutes'
				WHERE lock_name = $1`,
				[SCHEMA_LOCK_NAME],
			);
			expect((await inspectSchemaRolloutLock(baseQuery)).lock).toMatchObject({
				expired: true,
				mode: "scoped",
			});

			// Scoped and ordinary second callers are rejected and run no DDL.
			await expect(
				applySchema(baseQuery, { only: [DELEGATION_ROOT_MIGRATION] }),
			).rejects.toThrow(/automatic takeover on elapsed time is disabled/);
			await expect(applySchema(baseQuery, { migrations: [] })).rejects.toThrow(
				/automatic takeover on elapsed time is disabled/,
			);
			expect(
				await rows(
					engine,
					"SELECT indexname FROM pg_indexes WHERE indexname = 'idx_work_items_delegation_root'",
				),
			).toHaveLength(0);
			expect(await ledger(engine)).toEqual([]);

			// The first caller still owns the lock, ledgers, and releases it.
			ddlGate.resolve();
			const first = await firstRun;
			expect(first.applied).toEqual([AUDIT_POLL_MIGRATION]);
			expect(first.migrations[0]!.statements[0]!.retries).toBe(1);
			expect((await inspectSchemaRolloutLock(baseQuery)).lock).toBeNull();
		}, true);
	});

	test("explicit lock recovery requires verified quiescence and refuses a wrong, active, or renewed owner", async () => {
		const recovery = { ownerId: "owner", verifiedQuiescent: true as const };
		expect(parseSchemaLockReleaseBody(JSON.stringify(recovery))).toEqual(
			recovery,
		);
		for (const body of [
			{ ownerId: "owner" },
			{ ...recovery, verifiedQuiescent: false },
			{ ...recovery, ownerId: " " },
			{ ...recovery, extra: 1 },
		]) {
			expect(() => parseSchemaLockReleaseBody(JSON.stringify(body))).toThrow(
				RolloutError,
			);
		}
		await withPg(async (engine) => {
			const query = pgliteQuery(engine);
			await engine.exec(`CREATE TABLE core_copy_schema_locks (
				lock_name text PRIMARY KEY, owner_id text NOT NULL, mode text NOT NULL,
				acquired_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL
			)`);
			await engine.query(
				`INSERT INTO core_copy_schema_locks (lock_name, owner_id, mode, expires_at)
				VALUES ($1, $2, 'scoped', now() + interval '5 minutes')`,
				[SCHEMA_LOCK_NAME, recovery.ownerId],
			);
			const setExpiry = (offset: string) =>
				engine.query(
					`UPDATE core_copy_schema_locks SET expires_at = now() + $1::interval WHERE lock_name = $2`,
					[offset, SCHEMA_LOCK_NAME],
				);
			await expect(releaseSchemaRolloutLock(query, recovery)).rejects.toThrow(
				/still holds an active lease/,
			);
			await setExpiry("-10 minutes");
			await expect(
				releaseSchemaRolloutLock(query, { ...recovery, ownerId: "wrong" }),
			).rejects.toThrow(/held by a different owner/);

			const reporting =
				(match: string, row: Record<string, unknown>): PgQuery =>
				(sql, params) =>
					sql.includes(match)
						? Promise.resolve({ rows: [row] })
						: query(sql, params);
			await expect(
				releaseSchemaRolloutLock(
					reporting("FROM pg_stat_progress_create_index", {
						schema: "public",
						index_name: "idx",
						phase: "building index",
					}),
					recovery,
				),
			).rejects.toThrow(/CREATE INDEX build is still active/);
			await expect(
				releaseSchemaRolloutLock(
					reporting("FROM pg_stat_activity", {
						pid: 4242,
						state: "active",
						query: "ALTER TABLE work_items ADD COLUMN x text",
					}),
					recovery,
				),
			).rejects.toThrow(/schema DDL is still active/);

			// Renew after the preflight read and before the conditional delete.
			const racingRenewal: PgQuery = async (sql, params) => {
				if (sql.includes("DELETE FROM core_copy_schema_locks"))
					await setExpiry("5 minutes");
				return query(sql, params);
			};
			await expect(
				releaseSchemaRolloutLock(racingRenewal, recovery),
			).rejects.toThrow(/still holds an active lease/);
			expect((await inspectSchemaRolloutLock(query)).lock).toMatchObject({
				ownerId: recovery.ownerId,
				expired: false,
			});

			await setExpiry("-10 minutes");
			expect(await releaseSchemaRolloutLock(query, recovery)).toMatchObject({
				released: true,
				ownerId: recovery.ownerId,
				mode: "scoped",
			});
			expect(await releaseSchemaRolloutLock(query, recovery)).toEqual({
				released: false,
				reason: "no_lock",
			});
			await expect(
				applySchema(query, { migrations: [] }),
			).resolves.toMatchObject({ applied: [] });

			// The active-DDL probe runs this pattern in PostgreSQL's regex engine.
			for (const [sql, matched] of [
				["ALTER TABLE demo ADD COLUMN sample integer", true],
				["-- leading comment\nALTER TABLE demo ADD COLUMN x integer", true],
				["/* block comment */ ALTER TABLE demo ADD COLUMN x integer", true],
				["CREATE INDEX CONCURRENTLY idx ON work_items USING gin (title)", true],
				["SET lock_timeout = '5s'; ALTER TABLE demo ADD COLUMN x text", true],
				["DROP INDEX idx_example", true],
				["REINDEX TABLE work_items", true],
				["SELECT 'ALTER TABLE demo ADD COLUMN sample integer'", false],
				["DELETE FROM core_copy_schema_locks WHERE lock_name = 'x'", false],
				["REINDEXX TABLE demo", false],
			] as const) {
				const res = await engine.query<{ matched: boolean }>(
					`SELECT $1 ~* $2 AS matched`,
					[sql, ACTIVE_DDL_QUERY_PATTERN],
				);
				expect({ sql, matched: res.rows[0]?.matched }).toEqual({
					sql,
					matched,
				});
			}
		});
	});

	test("copy resumes from its checkpoint after a D1 overload", async () => {
		const sqlite = seedSource(1100);
		await withPg(async (engine) => {
			// Prepare #1 is the high-water probe, #2 the page-size probe, #3 the
			// first page read; fail the second page read so exactly one page is
			// checkpointed.
			const ports = await copyPorts(sqlite, engine, 4);
			const first = await copyTable(ports, "organizations");
			expect(first).toMatchObject({ status: "paused", done: false });
			expect(await organizationCount(engine)).toBe(500);
			// The run stays on; the next tick resumes the paused table.
			expect((await ports.store.runState()).mode).toBe("running");

			// The D1 failure is one-shot. Resume with the existing checkpoint.
			expect((await copyTable(ports, "organizations")).done).toBe(true);
			expect(await organizationCount(engine)).toBe(1100);
			expect((await verifyTable(ports, "organizations")).verified).toBe(true);
			const status = await copyStatus(ports);
			expect(
				status.tables.find((t) => t.table === "organizations")?.status,
			).toBe("verified");
		}, true).finally(() => sqlite.close());
	});

	test("insert-only copy keeps rows changed in Postgres and adds missing ones", async () => {
		const sqlite = seedSource(600);
		await withPg(async (engine) => {
			const ports = await copyPorts(sqlite, engine);
			// Postgres already holds one source row, changed after the switch.
			await engine.exec(
				"INSERT INTO organizations (id, name) VALUES ('org-1', 'changed in postgres')",
			);
			await ports.store.setInsertOnly(["organizations"]);
			expect((await copyTable(ports, "organizations")).done).toBe(true);
			expect(await organizationName(engine, "org-1")).toEqual({
				name: "changed in postgres",
			});
			expect(await organizationCount(engine)).toBe(600);
			expect((await verifyTable(ports, "organizations")).verified).toBe(true);
		}, true).finally(() => sqlite.close());
	});

	test("delta copies rows added and rows updated after the first copy", async () => {
		const sqlite = seedSource(600);
		await withPg(async (engine) => {
			const ports = await copyPorts(sqlite, engine);
			const window = {
				since: "2026-11-27T05:00:00.000Z",
				recentSince: "2026-11-20T00:00:00.000Z",
			};
			const addSourceRow = (id: string, at: string) =>
				sqlite.exec(
					`INSERT INTO organizations VALUES ('${id}','${id}','${id}','team','t-${id}',NULL,'d',1,'{}','{}','${at}','${at}')`,
				);
			expect((await copyTable(ports, "organizations")).done).toBe(true);
			// After the copy: one row changes, one is added.
			sqlite.exec(
				`UPDATE organizations SET name = 'renamed', updated_at = '2026-11-27T13:00:00.000Z' WHERE id = 'org-7'`,
			);
			addSourceRow("org-new", "2026-11-27T13:00:00.000Z");
			await startDelta(ports, window);
			const delta = await deltaTable(ports, "organizations");
			expect(delta.status).toBe("done");
			expect(delta.phases.map((p) => p.kind)).toEqual(["new", "updated"]);
			expect(await organizationName(engine, "org-7")).toEqual({
				name: "renamed",
			});
			expect(await organizationCount(engine)).toBe(601);

			// After the switch: the product changes org-7 in Postgres, D1 still
			// gets a late row, and a second insert-only delta adds only that row.
			await engine.query(
				`UPDATE organizations SET name = 'changed in postgres' WHERE id = 'org-7'`,
			);
			sqlite.exec(
				`UPDATE organizations SET name = 'stale d1', updated_at = '2026-11-27T14:00:00.000Z' WHERE id = 'org-7'`,
			);
			addSourceRow("org-late", "2026-11-27T14:00:00.000Z");
			await ports.store.setInsertOnly("all");
			await startDelta(ports, window);
			expect((await deltaTable(ports, "organizations")).status).toBe("done");
			expect(await organizationName(engine, "org-7")).toEqual({
				name: "changed in postgres",
			});
			expect(await organizationCount(engine)).toBe(602);
		}, true).finally(() => sqlite.close());
	});

	test("rollback replay writes captured Postgres changes back into D1 in order", async () => {
		const sqlite = seedSource(3);
		await withPg(async (engine) => {
			await engine.exec(`CREATE TABLE cutover_changes (
				id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
				table_name text NOT NULL, operation text NOT NULL,
				row jsonb NOT NULL, changed_at timestamptz NOT NULL DEFAULT now())`);
			const row = (id: string, name: string) =>
				JSON.stringify({
					id,
					name,
					slug: id,
					type: "team",
					descope_tenant_id: `t-${id}`,
					logo_url: null,
					description: "d",
					apps_count: 1,
					features: { plan: "pro" },
					metadata: { source: "pg" },
					created_at: "2026-11-27T18:00:00.000Z",
					updated_at: "2026-11-27T18:00:00.000Z",
				});
			await engine.query(
				`INSERT INTO cutover_changes (table_name, operation, row) VALUES
				 ('organizations','INSERT',$1::text::jsonb),
				 ('organizations','UPDATE',$2::text::jsonb),
				 ('organizations','DELETE',$3::text::jsonb),
				 ('not_a_core_table','INSERT','{"id":"x"}'::jsonb)`,
				[
					row("org-new", "New"),
					row("org-1", "renamed on pg"),
					row("org-2", "gone"),
				],
			);
			const d1 = createD1Facade(sqlite);
			const ports: Parameters<typeof replayChanges>[0] = {
				query: pgliteQuery(engine),
				store: memoryStore(),
				writeD1: async (statements) => {
					await d1.batch(
						statements.map((s) => d1.prepare(s.sql).bind(...s.params)),
					);
				},
			};
			const dry = await replayChanges(ports, { dryRun: true });
			expect(dry.applied).toBe(0);
			expect(dry.sample?.length).toBe(3);
			expect(
				sqlite.prepare(`SELECT count(*) AS n FROM organizations`).get(),
			).toEqual({ n: 3 });

			const result = await replayChanges(ports);
			expect(result).toMatchObject({ applied: 3, done: true, cursor: 4 });
			expect(result.skipped).toEqual([{ table: "not_a_core_table", count: 1 }]);
			expect(
				sqlite
					.prepare(`SELECT id, name, features FROM organizations ORDER BY id`)
					.all(),
			).toEqual([
				{ id: "org-1", name: "renamed on pg", features: '{"plan":"pro"}' },
				{ id: "org-3", name: "Org 3", features: '{"plan":"pro","seat":3}' },
				{ id: "org-new", name: "New", features: '{"plan":"pro"}' },
			]);
			// Replaying again from the stored cursor does nothing.
			expect((await replayChanges(ports)).applied).toBe(0);
		}, true).finally(() => sqlite.close());
	});

	test("manageCaptureTriggers updates one table per transaction in canonical order and retries lock timeouts", async () => {
		await withPg(async (engine) => {
			await engine.exec(`
				CREATE TABLE work_items (id text PRIMARY KEY);
				CREATE TABLE organizations (id text PRIMARY KEY);
				CREATE FUNCTION cutover_capture() RETURNS trigger LANGUAGE plpgsql
					AS $$ BEGIN RETURN COALESCE(NEW, OLD); END; $$;
			`);
			const tx = (table: string, ddl: (on: string) => string) =>
				`BEGIN; SET LOCAL lock_timeout = '250ms'; ${ddl(`"public"."${table}"`)}; COMMIT;`;
			const create = (on: string) =>
				`CREATE OR REPLACE TRIGGER cutover_capture AFTER INSERT OR UPDATE OR DELETE ON ${on} FOR EACH ROW EXECUTE FUNCTION cutover_capture()`;
			const drop = (on: string) =>
				`DROP TRIGGER IF EXISTS cutover_capture ON ${on}`;
			const baseQuery = pgliteQuery(engine);
			const ddlLog: string[] = [];
			let failWorkItemsOnce = true;
			const query: PgQuery = async (sql, params) => {
				if (sql.startsWith("BEGIN;")) ddlLog.push(sql);
				if (failWorkItemsOnce && sql === tx("work_items", drop)) {
					failWorkItemsOnce = false;
					throw lockTimeout();
				}
				return baseQuery(sql, params);
			};
			const options = { lockTimeoutMs: 250, wait: noWait };
			const triggerCount = () =>
				rows(
					engine,
					"SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'cutover_capture' AND NOT tgisinternal",
				);

			expect(await manageCaptureTriggers(query, "attach", options)).toEqual({
				action: "attach",
				updated: 2,
				retries: 0,
			});
			expect(ddlLog).toEqual([
				tx("organizations", create),
				tx("work_items", create),
			]);
			expect(await triggerCount()).toEqual([{ n: 2 }]);

			ddlLog.length = 0;
			expect(
				await manageCaptureTriggers(query, "detach", {
					...options,
					maxAttempts: 2,
				}),
			).toEqual({ action: "detach", updated: 2, retries: 1 });
			expect(ddlLog).toEqual([
				tx("organizations", drop),
				tx("work_items", drop),
				tx("work_items", drop),
			]);
			expect(await triggerCount()).toEqual([{ n: 0 }]);
		}, true);
	});
});
