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
import { coreCopyPlan, planTable } from "./plan.ts";
import {
	readRestoreUniquesReceipt,
	recordRestoreUniquesNotice,
} from "./migration-receipt.ts";
import { manageCaptureTriggers } from "./capture.ts";
import { replayChanges } from "./replay.ts";
import { ProgressStore, type CheckpointStore } from "./store.ts";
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
	API_KEY_JSONB_GUARDS_MIGRATION,
	DEFERRED_BUNDLED_MIGRATIONS,
	classifyStatement,
	inspectSchemaRolloutLock,
	KERNEL_ARCHIVE_PILOT_MIGRATION,
	LEARNING_INTERACTION_ORG_SUMMARIES_MIGRATION,
	MEMORY_RECALL_VECTOR_MIGRATION,
	migrationSha256,
	parseSchemaLockReleaseBody,
	parseSchemaRequestBody,
	releaseSchemaRolloutLock,
	RESTORE_TASK_AND_CATALOG_UNIQUES_MIGRATION,
	REVIEWED_ADDITIVE_MIGRATIONS,
	RolloutError,
	SCHEMA_LOCK_NAME,
	withSchemaRolloutLock,
} from "./schema-rollout.ts";

function memoryStore(): CheckpointStore {
	const map = new Map<string, string>();
	return {
		get: async (key) => map.get(key) ?? null,
		put: async (key, value) => {
			map.set(key, value);
		},
	};
}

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

/** organizations: 12 plan columns, two json kinds, one bigint. */
function seedSource(rowCount: number) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`CREATE TABLE organizations (
		id TEXT PRIMARY KEY,
		name TEXT,
		slug TEXT,
		type TEXT,
		descope_tenant_id TEXT,
		logo_url TEXT,
		description TEXT,
		apps_count INTEGER,
		features TEXT,
		metadata TEXT,
		created_at TEXT,
		updated_at TEXT
	)`);
	const insert = sqlite.prepare(
		`INSERT INTO organizations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	for (let i = 1; i <= rowCount; i += 1) {
		insert.run(
			`org-${i}`,
			`Org ${i}`,
			`org-${i}`,
			"team",
			`tenant-${i}`,
			null,
			`description ${i}`,
			i,
			`{"plan":"pro","seat":${i % 7}}`,
			`{"source":"test"}`,
			"2026-01-01T00:00:00.000Z",
			"2026-01-02T00:00:00.000Z",
		);
	}
	return sqlite;
}

async function targetSchema(engine: PGlite) {
	await engine.exec(`CREATE TABLE organizations (
		id text PRIMARY KEY,
		name text,
		slug text,
		type text,
		descope_tenant_id text,
		logo_url text,
		description text,
		apps_count bigint,
		features jsonb,
		metadata jsonb,
		created_at text,
		updated_at text
	)`);
}

function d1Port(sqlite: DatabaseSync, failOnPrepare?: number) {
	let prepares = 0;
	const db = createD1Facade(sqlite, {
		onPrepare: () => {
			prepares += 1;
			if (failOnPrepare !== undefined && prepares === failOnPrepare)
				throw new Error("D1_ERROR: D1 database is overloaded");
		},
	});
	return {
		readD1: async (sql: string, params: (string | number | null)[]) => {
			const result = await db
				.prepare(sql)
				.bind(...params)
				.all();
			return result.results as Record<string, unknown>[];
		},
		prepareCount: () => prepares,
	};
}

describe("core-copy worker", () => {
	test("generated plan and migrations match the source schemas", async () => {
		const plan = await buildCoreCopyPlan();
		expect(coreCopyPlanSource(plan)).toBe(
			readFileSync(
				fileURLToPath(new URL("./plan.generated.ts", import.meta.url)),
				"utf8",
			),
		);
		expect(coreCopyMigrationSource()).toBe(
			readFileSync(
				fileURLToPath(new URL("./migrations.generated.ts", import.meta.url)),
				"utf8",
			),
		);
		expect(apiMigrationSource()).toBe(
			readFileSync(apiMigrationManifest, "utf8"),
		);
		expect(CORE_COPY_MIGRATIONS.length).toBeGreaterThan(0);
	});

	test("plan skips the cutover-excluded tables and keeps keys in columns", () => {
		const names = new Set(coreCopyPlan().map((entry) => entry.table));
		expect(names.has("cms_restore_permits")).toBe(false);
		expect(names.has("cms_restore_fences")).toBe(false);
		expect(names.has("learning_interaction_org_summaries")).toBe(false);
		for (const entry of coreCopyPlan()) {
			expect(entry.keys.length).toBeGreaterThan(0);
			for (const key of entry.keys) expect(entry.columns).toHaveProperty(key);
		}
		expect(planTable("organizations")?.columns.features).toBe("json");
	});

	const DELEGATION_ROOT_MIGRATION =
		"20261129113000_work_items_delegation_root_index";
	const AUDIT_POLL_MIGRATION =
		"20261129095736_audit-delivery-outbox-poll-order";
	const TITLE_TRGM_MIGRATION = "20261129113642_work-items-title-trgm";
	const MIXED_MIGRATION = "20261129062012_work_items_delegation_root_index";
	const DROP_TABLES_MIGRATION =
		"20261129124101_drop_approval_simulation_dependency_tables";
	const REVIEW_POLICY_MIGRATION = "20261130172210_work_review_policy";
	const REVIEW_HAND_IN_MIGRATION = "20261130184500_work_review_policy_hand_in";
	const REVIEW_SESSION_MIGRATION =
		"20261130200000_work_review_session_independence";
	const REVIEW_BACKLOG_MIGRATION =
		"20261130200619_work_review_default_none_backlog";
	const WAVE_1C_DROP_MIGRATION = "20261209140358_drop-wave-1c-leftover-tables";
	const CATALOG_SEARCH_DROP_MIGRATION =
		"20261210200213_drop-superseded-catalog-search-indexes";

	test("Ship releases ahead of the deferred Wave 1C and catalog search drops", () => {
		// Ship's schema gate releases core-store Workers past a pending deferred
		// migration only when it says afterRelease; every other one holds them.
		expect(
			Object.values(DEFERRED_BUNDLED_MIGRATIONS)
				.filter((migration) => migration.afterRelease)
				.map((migration) => migration.name),
		).toEqual([WAVE_1C_DROP_MIGRATION, CATALOG_SEARCH_DROP_MIGRATION]);
	});

	test("POST /schema request parser fails closed on malformed JSON, null, and invalid shapes", () => {
		expect(parseSchemaRequestBody("")).toEqual({ mode: "ordinary" });
		expect(
			parseSchemaRequestBody(JSON.stringify({ only: [AUDIT_POLL_MIGRATION] })),
		).toEqual({ mode: "scoped", only: [AUDIT_POLL_MIGRATION] });
		expect(
			parseSchemaRequestBody(
				JSON.stringify({ allowDeferred: [MIXED_MIGRATION] }),
			),
		).toEqual({ mode: "ordinary", allowDeferred: [MIXED_MIGRATION] });
		expect(
			parseSchemaRequestBody(
				JSON.stringify({ deferredOnly: [MIXED_MIGRATION] }),
			),
		).toEqual({ mode: "ordinary", deferredOnly: [MIXED_MIGRATION] });
		expect(
			parseSchemaRequestBody(JSON.stringify({ regularOnly: true })),
		).toEqual({ mode: "ordinary", regularOnly: true });

		const invalidBodies = [
			"null",
			"{bad json",
			"   ",
			"{}",
			"[]",
			"true",
			"123",
			'"string"',
			JSON.stringify({ only: [] }),
			JSON.stringify({ only: [AUDIT_POLL_MIGRATION, AUDIT_POLL_MIGRATION] }),
			JSON.stringify({ only: [" "] }),
			JSON.stringify({ only: [123] }),
			JSON.stringify({ only: [AUDIT_POLL_MIGRATION], extra: true }),
			JSON.stringify({
				only: [AUDIT_POLL_MIGRATION],
				allowDeferred: [MIXED_MIGRATION],
			}),
			JSON.stringify({ allowDeferred: [] }),
			JSON.stringify({ regularOnly: false }),
			JSON.stringify({ regularOnly: "yes" }),
			JSON.stringify({ regularOnly: true, only: [AUDIT_POLL_MIGRATION] }),
		];
		for (const raw of invalidBodies) {
			expect(() => parseSchemaRequestBody(raw)).toThrow(RolloutError);
			try {
				parseSchemaRequestBody(raw);
			} catch (error) {
				expect((error as RolloutError).status).toBe(400);
			}
		}
	});

	test("regularOnly applies every non-deferred migration and leaves deferred ones pending", async () => {
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			const query = pgliteQuery(engine);
			const first = await applySchema(query, { regularOnly: true });
			const deferredNames = CORE_COPY_MIGRATIONS.map((m) => m.name).filter(
				(name) => name in DEFERRED_BUNDLED_MIGRATIONS,
			);
			expect(first.deferredPending).toEqual(deferredNames);
			expect(first.applied.some((n) => n in DEFERRED_BUNDLED_MIGRATIONS)).toBe(
				false,
			);
			// The archive lake view is a regular migration: Ship applies it with
			// regularOnly while the deferred ones stay pending.
			expect(first.applied).toContain(
				"20261209093906_archive-lake-work-completions",
			);
			expect(
				(
					await engine.query(
						"SELECT to_regclass('archive_lake.work_completions') IS NOT NULL AS present",
					)
				).rows,
			).toEqual([{ present: true }]);
			// The gate computes remaining = total - alreadyApplied - applied.
			expect(first.total - first.alreadyApplied - first.applied.length).toBe(
				deferredNames.length,
			);
			const ledger = await engine.query(
				`SELECT name FROM core_copy_migrations`,
			);
			expect(
				ledger.rows.some(
					(r) =>
						String((r as { name: string }).name) in DEFERRED_BUNDLED_MIGRATIONS,
				),
			).toBe(false);
			const again = await applySchema(query, { regularOnly: true });
			expect(again.applied).toHaveLength(0);
			expect(again.deferredPending).toEqual(deferredNames);
			await expect(
				applySchema(query, {
					regularOnly: true,
					allowDeferred: [MIXED_MIGRATION],
				}),
			).rejects.toThrow(/cannot be combined/);
		} finally {
			await engine.close();
		}
	}, 120_000);

	test("regularOnly leaves a hand-made archive lake view in place and records its migration", async () => {
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			const query = pgliteQuery(engine);
			// Production: the view was created by hand with the reader's grants.
			await engine.exec(`
				CREATE SCHEMA archive_lake;
				CREATE VIEW archive_lake.work_completions AS SELECT 'hand-made'::text AS marker;
			`);
			const result = await applySchema(query, { regularOnly: true });
			expect(result.applied).toContain(
				"20261209093906_archive-lake-work-completions",
			);
			const view = await engine.query(
				"SELECT * FROM archive_lake.work_completions",
			);
			expect(view.rows).toEqual([{ marker: "hand-made" }]);
		} finally {
			await engine.close();
		}
	}, 120_000);

	test("ordinary applySchema isolates pending deferred drops unless explicitly authorized", async () => {
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			const query = pgliteQuery(engine);
			await expect(applySchema(query)).rejects.toThrow(
				/deferred bundled migration\(s\) are pending/,
			);
			await expect(
				applySchema(query, { allowDeferred: [MIXED_MIGRATION] }),
			).rejects.toThrow(
				`are pending: ${DROP_TABLES_MIGRATION}, ${MEMORY_RECALL_VECTOR_MIGRATION}, ${KERNEL_ARCHIVE_PILOT_MIGRATION}, ${REVIEW_HAND_IN_MIGRATION}, ${REVIEW_SESSION_MIGRATION}, ${REVIEW_BACKLOG_MIGRATION}, ${API_KEY_JSONB_GUARDS_MIGRATION}, ${LEARNING_INTERACTION_ORG_SUMMARIES_MIGRATION}, ${RESTORE_TASK_AND_CATALOG_UNIQUES_MIGRATION}, ${WAVE_1C_DROP_MIGRATION}, ${CATALOG_SEARCH_DROP_MIGRATION}`,
			);
			// Zero DDL ran from migrations: ledger exists only for inspection and has 0 rows.
			const emptyLedger = await engine.query(
				`SELECT count(*)::int AS n FROM core_copy_migrations`,
			);
			expect((emptyLedger.rows[0] as { n: number }).n).toBe(0);

			const first = await applySchema(query, {
				allowDeferred: [
					MIXED_MIGRATION,
					DROP_TABLES_MIGRATION,
					MEMORY_RECALL_VECTOR_MIGRATION,
					KERNEL_ARCHIVE_PILOT_MIGRATION,
					REVIEW_HAND_IN_MIGRATION,
					REVIEW_SESSION_MIGRATION,
					REVIEW_BACKLOG_MIGRATION,
					API_KEY_JSONB_GUARDS_MIGRATION,
					LEARNING_INTERACTION_ORG_SUMMARIES_MIGRATION,
					RESTORE_TASK_AND_CATALOG_UNIQUES_MIGRATION,
					WAVE_1C_DROP_MIGRATION,
					CATALOG_SEARCH_DROP_MIGRATION,
				],
			});
			expect(first.applied).toHaveLength(CORE_COPY_MIGRATIONS.length);
			const searchIndexes = await engine.query<{ indexname: string }>(`
				SELECT indexname FROM pg_indexes
				WHERE schemaname = 'catalog'
				  AND indexname IN (
					'app_catalog_search_trgm_idx', 'app_catalog_search_lower_trgm_idx',
					'mcp_tools_description_trgm_idx', 'mcp_tools_description_lower_trgm_idx',
					'mcp_tools_name_title_trgm_idx', 'mcp_tools_name_title_lower_trgm_idx'
				  )
				ORDER BY indexname
			`);
			expect(searchIndexes.rows.map(({ indexname }) => indexname)).toEqual([
				"app_catalog_search_lower_trgm_idx",
				"mcp_tools_description_lower_trgm_idx",
				"mcp_tools_name_title_lower_trgm_idx",
			]);
			// The lake's standby reader sees completions only, in three columns.
			// Replica role skips the foreign keys this two-row fixture lacks.
			await engine.exec(`
				SET session_replication_role = replica;
				INSERT INTO work_events (id, org_id, work_item_id, event_type, actor_type, actor_id, occurred_at)
				VALUES ('e1', 'org-a', 'w1', 'work.completed', 'user', 'u1', '2026-12-01T00:00:00Z'),
					('e2', 'org-a', 'w2', 'work.accepted', 'user', 'u1', '2026-12-01T00:00:00Z');
				SET session_replication_role = DEFAULT;
			`);
			const completions = await engine.query(
				"SELECT * FROM archive_lake.work_completions",
			);
			expect(completions.rows).toEqual([
				{
					org_id: "org-a",
					work_item_id: "w1",
					occurred_at: "2026-12-01T00:00:00Z",
				},
			]);
			const kernelTables = await engine.query(`
				SELECT n.nspname AS schema, c.relkind AS kind, pg_get_constraintdef(k.oid) AS primary_key
				FROM pg_class c
				JOIN pg_namespace n ON n.oid = c.relnamespace
				JOIN pg_constraint k ON k.conrelid = c.oid AND k.contype = 'p'
				WHERE c.relname = 'kernel_runtime_events'
				ORDER BY n.nspname
			`);
			expect(kernelTables.rows).toEqual([
				{
					schema: "kernel_archive_pilot",
					kind: "p",
					primary_key: "PRIMARY KEY (id, created_at)",
				},
				{ schema: "public", kind: "r", primary_key: "PRIMARY KEY (id)" },
			]);
			const second = await applySchema(query);
			expect(second.applied).toHaveLength(0);
			expect(second.alreadyApplied).toBe(CORE_COPY_MIGRATIONS.length);
			const ledger = await engine.query(
				`SELECT count(*)::int AS n FROM core_copy_migrations`,
			);
			expect((ledger.rows[0] as { n: number }).n).toBe(
				CORE_COPY_MIGRATIONS.length,
			);
		} finally {
			await engine.close();
		}
	});

	test("restore-uniques receipt combines the exact ledger entry with apply notices", async () => {
		const engine = new PGlite();
		try {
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
			const migration = CORE_COPY_MIGRATIONS.find(
				({ name }) => name === RESTORE_TASK_AND_CATALOG_UNIQUES_MIGRATION,
			)!;
			const counts = {};
			const query = pgliteQuery(engine, {
				onNotice: (notice) =>
					recordRestoreUniquesNotice(counts, notice.message),
			});
			expect(await readRestoreUniquesReceipt(query)).toMatchObject({
				outcome: "not_recorded",
				appliedAt: null,
				applyCounts: null,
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
		} finally {
			await engine.close();
		}
	});

	test("deferredOnly applies just the named deferred migration and leaves others pending", async () => {
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			const query = pgliteQuery(engine);
			await expect(
				applySchema(query, { deferredOnly: [REVIEW_HAND_IN_MIGRATION] }),
			).rejects.toThrow(/regular migration\(s\) are pending/);
			const held = new Set([
				REVIEW_HAND_IN_MIGRATION,
				REVIEW_SESSION_MIGRATION,
				REVIEW_BACKLOG_MIGRATION,
				KERNEL_ARCHIVE_PILOT_MIGRATION,
				API_KEY_JSONB_GUARDS_MIGRATION,
				LEARNING_INTERACTION_ORG_SUMMARIES_MIGRATION,
				RESTORE_TASK_AND_CATALOG_UNIQUES_MIGRATION,
				WAVE_1C_DROP_MIGRATION,
				CATALOG_SEARCH_DROP_MIGRATION,
			]);
			await applySchema(query, {
				migrations: CORE_COPY_MIGRATIONS.filter((m) => !held.has(m.name)),
				allowDeferred: [
					MIXED_MIGRATION,
					DROP_TABLES_MIGRATION,
					MEMORY_RECALL_VECTOR_MIGRATION,
				],
			});
			const result = await applySchema(query, {
				deferredOnly: [REVIEW_HAND_IN_MIGRATION],
			});
			expect(result.applied).toEqual([REVIEW_HAND_IN_MIGRATION]);
			const summary = await applySchema(query, {
				deferredOnly: [LEARNING_INTERACTION_ORG_SUMMARIES_MIGRATION],
			});
			expect(summary.applied).toEqual([
				LEARNING_INTERACTION_ORG_SUMMARIES_MIGRATION,
			]);
			await expect(
				applySchema(query, { deferredOnly: [REVIEW_HAND_IN_MIGRATION] }),
			).rejects.toThrow(/not pending/);
			await expect(applySchema(query)).rejects.toThrow(
				KERNEL_ARCHIVE_PILOT_MIGRATION,
			);
		} finally {
			await engine.close();
		}
	});

	test("API-key JSONB guard repairs spill and validates after an interrupted rollout", async () => {
		const engine = new PGlite();
		try {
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
					migrations: CORE_COPY_MIGRATIONS.filter(
						(migration) => migration.name === API_KEY_JSONB_GUARDS_MIGRATION,
					),
				});
			await expect(rollout()).rejects.toThrow(/violated by some row/);
			expect(
				(
					await engine.query(
						"SELECT convalidated FROM pg_constraint WHERE conname = 'api_keys_jsonb_guard'",
					)
				).rows,
			).toEqual([{ convalidated: false }]);
			expect(
				(await engine.query("SELECT name FROM core_copy_migrations")).rows,
			).toEqual([]);
			expect(
				(
					await engine.query(
						"SELECT id, octet_length(metadata::text) AS bytes FROM api_keys ORDER BY id",
					)
				).rows,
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
			expect(
				(
					await engine.query(
						"SELECT convalidated FROM pg_constraint WHERE conname = 'api_keys_jsonb_guard'",
					)
				).rows,
			).toEqual([{ convalidated: true }]);
			await expect(
				engine.query(
					`UPDATE api_keys SET metadata = '"{}"' WHERE id = 'notes'`,
				),
			).rejects.toMatchObject({
				code: "23514",
				constraint: "api_keys_jsonb_guard",
			});
			await expect(
				engine.query(
					`UPDATE api_keys SET metadata = jsonb_build_object('notes', repeat('x', 17000)) WHERE id = 'notes'`,
				),
			).rejects.toMatchObject({
				code: "23514",
				constraint: "api_keys_jsonb_guard",
			});
		} finally {
			await engine.close();
		}
	});

	test("reviewed plain columns apply once and refuse a differing live column", async () => {
		const engine = new PGlite();
		try {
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
			const first = await applySchema(query, { only });
			expect(first.applied).toEqual(only);
			expect(
				first.migrations[0]!.statements.map((statement) => statement.outcome),
			).toEqual(Array(7).fill("created"));
			expect(
				(
					await engine.query(
						"SELECT review_policy, review_round::int AS round FROM work_items",
					)
				).rows,
			).toEqual([{ review_policy: "check", round: 0 }]);
			const replay = await applySchema(query, { only });
			expect(replay.migrations[0]!.statements.map((s) => s.outcome)).toEqual(
				Array(7).fill("verified"),
			);
		} finally {
			await engine.close();
		}
	});

	test("reviewed recall vector rollout validates assets and backfills one bounded page", async () => {
		const engine = new PGlite();
		try {
			const query = pgliteQuery(engine);
			const only = [MEMORY_RECALL_VECTOR_MIGRATION];
			await engine.exec(`CREATE TABLE memory_facts (id text PRIMARY KEY, summary text, content text NOT NULL);
				INSERT INTO memory_facts VALUES ('a', 'Blue', 'vessel'), ('b', NULL, 'orchard');
				ALTER TABLE memory_facts ADD COLUMN recall_vector tsvector DEFAULT ''::tsvector`);
			await expect(applySchema(query, { only })).rejects.toThrow(
				/addColumn public.memory_facts.recall_vector differs/,
			);
			await engine.exec("ALTER TABLE memory_facts DROP COLUMN recall_vector");

			const first = await applySchema(query, { only });
			expect(first.applied).toEqual(only);
			expect(
				first.migrations[0]!.statements.map(({ kind, outcome }) => [
					kind,
					outcome,
				]),
			).toEqual([
				["addColumn", "created"],
				["function", "created"],
				["trigger", "created"],
				["index", "created"],
			]);
			expect(await backfillMemoryRecallVector(query, 1, null)).toEqual({
				updated: 1,
				nextAfter: "a",
			});
			expect(await backfillMemoryRecallVector(query, 1, "a")).toEqual({
				updated: 1,
				nextAfter: "b",
			});
			expect(await backfillMemoryRecallVector(query, 1, null)).toEqual({
				updated: 0,
				nextAfter: null,
			});
			await engine.exec(`UPDATE memory_facts SET content = 'cargo' WHERE id = 'a';
				INSERT INTO memory_facts (id, content) VALUES ('c', 'canal')`);
			expect(
				(
					await engine.query(
						"SELECT id, recall_vector::text AS vector FROM memory_facts ORDER BY id",
					)
				).rows,
			).toEqual([
				{ id: "a", vector: "'blue':1 'cargo':2" },
				{ id: "b", vector: "'orchard':1" },
				{ id: "c", vector: "'canal':1" },
			]);

			const replay = await applySchema(query, { only });
			expect(replay.migrations[0]!.statements.map((s) => s.outcome)).toEqual(
				Array(4).fill("verified"),
			);
			await engine.exec(
				"ALTER TABLE memory_facts DISABLE TRIGGER memory_facts_set_recall_vector",
			);
			await expect(applySchema(query, { only })).rejects.toThrow(
				/trigger .* differs/,
			);
			await engine.exec(`ALTER TABLE memory_facts ENABLE TRIGGER memory_facts_set_recall_vector;
				ALTER FUNCTION set_memory_fact_recall_vector() SECURITY DEFINER`);
			await expect(applySchema(query, { only })).rejects.toThrow(
				/function .* differs/,
			);
		} finally {
			await engine.close();
		}
	});

	test("scoped apply builds the reviewed hot-read indexes on the full migrated schema", async () => {
		const heavy = "20261129120002_heavy-query-indexes";
		const csp = "20261129121720_app-tool-csp-domains-tool-index";
		const domainSequence = "20261129152153_hot-read-domain-sequence-indexes";
		const reviewed = [heavy, csp, domainSequence];
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			for (const m of CORE_COPY_MIGRATIONS) {
				if (reviewed.includes(m.name)) continue;
				for (const chunk of m.sql.split("--> statement-breakpoint"))
					if (chunk.trim()) await engine.exec(chunk);
			}
			const query = pgliteQuery(engine);
			const result = await applySchema(query, { only: reviewed });
			expect(result.applied).toEqual(reviewed);
			const receipts = result.migrations.flatMap((m) => m.statements);
			expect(receipts).toHaveLength(12);
			for (const receipt of receipts) {
				expect(receipt.outcome).toBe("created");
				expect(receipt.valid).toBe(true);
			}
			const again = await applySchema(query, { only: reviewed });
			expect(
				again.migrations.flatMap((m) => m.statements).map((s) => s.outcome),
			).toEqual(Array(12).fill("verified"));
		} finally {
			await engine.close();
		}
	});

	const INSPECTIONS_MIGRATION = "20261129162021_work_attempt_inspections";

	test("scoped apply creates the reviewed inspections table, indexes and foreign keys while destructive migrations stay pending", async () => {
		const pending = [
			MIXED_MIGRATION,
			DROP_TABLES_MIGRATION,
			INSPECTIONS_MIGRATION,
		];
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			for (const m of CORE_COPY_MIGRATIONS) {
				if (pending.includes(m.name)) continue;
				for (const chunk of m.sql.split("--> statement-breakpoint"))
					if (chunk.trim()) await engine.exec(chunk);
			}
			const query = pgliteQuery(engine);
			const result = await applySchema(query, {
				only: [INSPECTIONS_MIGRATION],
			});
			expect(result.applied).toEqual([INSPECTIONS_MIGRATION]);
			expect(
				result.migrations[0]!.statements.map((r) => [
					r.kind,
					r.name,
					r.outcome,
				]),
			).toEqual([
				["table", "work_attempt_inspections", "created"],
				["index", "uniq_work_attempt_inspection_request", "created"],
				["index", "idx_work_attempt_inspection_attempt_status", "created"],
				[
					"foreignKey",
					"work_attempt_inspections_org_id_organizations_id_fk",
					"created",
				],
				["foreignKey", "fk_work_attempt_inspection_item_org", "created"],
			]);
			const ledger = await engine.query(
				`SELECT name FROM core_copy_migrations`,
			);
			expect(ledger.rows.map((r) => r.name)).toEqual([INSPECTIONS_MIGRATION]);
			const fks = await engine.query(
				`SELECT conname FROM pg_constraint
				WHERE conrelid = 'work_attempt_inspections'::regclass AND contype = 'f'
				ORDER BY conname`,
			);
			expect(fks.rows.map((r) => r.conname)).toEqual([
				"fk_work_attempt_inspection_item_org",
				"work_attempt_inspections_org_id_organizations_id_fk",
			]);
			// The destructive migrations did not run: their tables, column and
			// indexes are untouched, and the ordinary path still refuses.
			const survivors = await engine.query(
				`SELECT to_regclass('tedi_approval_simulations') AS sims,
					to_regclass('tedi_approval_dependency_events') AS events,
					to_regclass('idx_memory_domains_org') AS dropped_index,
					(SELECT count(*)::int FROM information_schema.columns
						WHERE table_name = 'tedi_approval_execution_receipts'
							AND column_name = 'simulation_id') AS simulation_column`,
			);
			expect(survivors.rows[0]).toMatchObject({
				sims: "tedi_approval_simulations",
				events: "tedi_approval_dependency_events",
				dropped_index: "idx_memory_domains_org",
				simulation_column: 1,
			});
			await expect(applySchema(query)).rejects.toThrow(
				/deferred bundled migration\(s\) are pending/,
			);

			// Replay re-validates the table and both foreign keys, not just indexes.
			const again = await applySchema(query, { only: [INSPECTIONS_MIGRATION] });
			expect(again.alreadyApplied).toBe(1);
			expect(again.migrations[0]!.statements.map((r) => r.outcome)).toEqual(
				Array(5).fill("verified"),
			);
			await engine.exec(
				`ALTER TABLE work_attempt_inspections DROP CONSTRAINT fk_work_attempt_inspection_item_org`,
			);
			await expect(
				applySchema(query, { only: [INSPECTIONS_MIGRATION] }),
			).rejects.toThrow(
				/foreign key fk_work_attempt_inspection_item_org .* is absent/,
			);
		} finally {
			await engine.close();
		}
	});

	test("scoped apply fails closed on a pre-existing different inspections table without dropping it", async () => {
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			await engine.exec(`CREATE TABLE work_attempt_inspections (
				id text PRIMARY KEY, org_id text
			);
			INSERT INTO work_attempt_inspections VALUES ('keep', 'org-1');`);
			await expect(
				applySchema(pgliteQuery(engine), { only: [INSPECTIONS_MIGRATION] }),
			).rejects.toThrow(/exists with different columns/);
			const kept = await engine.query(
				`SELECT id FROM work_attempt_inspections`,
			);
			expect(kept.rows.map((r) => r.id)).toEqual(["keep"]);
			const ledger = await engine.query(
				`SELECT count(*)::int AS n FROM core_copy_migrations`,
			);
			expect((ledger.rows[0] as { n: number }).n).toBe(0);
		} finally {
			await engine.close();
		}
	});

	test("scoped classifier still refuses drops, other ALTER forms and foreign keys on tables it did not create", async () => {
		for (const statement of [
			`DROP TABLE "tedi_approval_simulations";`,
			`ALTER TABLE "tedi_approval_execution_receipts" DROP COLUMN "simulation_id";`,
			`ALTER TABLE "a" DROP CONSTRAINT "a_fk";`,
			`ALTER TABLE "a" ADD COLUMN "b" integer;`,
			`ALTER TABLE "a" ADD COLUMN "b" text DEFAULT now();`,
			`ALTER TABLE "a" ADD COLUMN "b" bigint DEFAULT 'x';`,
			`ALTER TABLE "a" ADD COLUMN "b" text; DROP TABLE "c";`,
			`ALTER TABLE "a" ADD CONSTRAINT "a_fk" FOREIGN KEY ("b") REFERENCES "c"("id") NOT VALID;`,
			`ALTER TABLE "a" ADD CONSTRAINT "a_fk" FOREIGN KEY ("b") REFERENCES "c"("id"); DROP TABLE "c";`,
			`CREATE TABLE IF NOT EXISTS "a" ("id" text);`,
			`CREATE TABLE "a" ("id" text) INHERITS ("b");`,
			`CREATE TABLE "a" ("id" text); DROP TABLE "b";`,
		]) {
			expect(classifyStatement(statement).kind).toBe("other");
		}
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			const name = "20261129999999_reviewed_drop";
			const drop = `DROP TABLE "organizations";`;
			await expect(
				applySchema(pgliteQuery(engine), {
					only: [name],
					migrations: [{ name, sql: drop }],
					reviewedMigrations: {
						[name]: {
							name,
							sha256: migrationSha256(drop),
							statements: [
								{
									kind: "table",
									schema: "public",
									name: "organizations",
									columns: [],
									primaryKey: { name: "organizations_pkey", columns: ["id"] },
								},
							],
						},
					},
				}),
			).rejects.toThrow(/not additive/);
			const fkOnly = `ALTER TABLE "work_items" ADD CONSTRAINT "fk_x" FOREIGN KEY ("org_id") REFERENCES "organizations"("id");`;
			await expect(
				applySchema(pgliteQuery(engine), {
					only: [name],
					migrations: [{ name, sql: fkOnly }],
					reviewedMigrations: {
						[name]: {
							name,
							sha256: migrationSha256(fkOnly),
							statements: [
								{
									kind: "foreignKey",
									schema: "public",
									table: "work_items",
									name: "fk_x",
									expectedDef:
										"FOREIGN KEY (org_id) REFERENCES organizations(id)",
								},
							],
						},
					},
				}),
			).rejects.toThrow(/does not create/);
			const ledger = await engine.query(
				`SELECT to_regclass('core_copy_migrations') AS t`,
			);
			expect(ledger.rows[0]!.t).toBeNull();
		} finally {
			await engine.close();
		}
	});

	async function rolloutTables(engine: PGlite) {
		await engine.exec(`CREATE TABLE work_items (
			org_id text, delegation_root_id text, title text
		);
		CREATE TABLE audit_delivery_outbox ("timestamp" timestamptz, id text);
		CREATE TABLE docs_sites (id text PRIMARY KEY);
		CREATE TABLE organizations (id text PRIMARY KEY);
		CREATE INDEX idx_survives ON organizations (id);`);
	}

	test.each([
		[
			"20261130122302_runner_policy",
			[
				["table", "created"],
				["foreignKey", "created"],
			],
		],
		[
			"20261130133446_routing_mode",
			[
				["table", "created"],
				["table", "created"],
				["index", "created"],
				["foreignKey", "created"],
				["foreignKey", "created"],
			],
		],
		["20261130200001_docs-github-connection", [["addColumn", "created"]]],
	])("scoped apply creates and then verifies %s", async (name, expected) => {
		const engine = new PGlite();
		try {
			await rolloutTables(engine);
			const query = pgliteQuery(engine);
			const only = [name];
			const result = await applySchema(query, { only });
			expect(result.applied).toEqual(only);
			expect(
				result.migrations[0]?.statements.map(({ kind, outcome }) => [
					kind,
					outcome,
				]),
			).toEqual(expected);
			expect(
				(await applySchema(query, { only })).migrations[0]?.statements.map(
					({ outcome }) => outcome,
				),
			).toEqual(expected.map(() => "verified"));
		} finally {
			await engine.close();
		}
	});

	test("scoped apply rolls out all three reviewed additive migrations and validates on replay", async () => {
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			await rolloutTables(engine);
			const query = pgliteQuery(engine);
			const result = await applySchema(query, {
				only: [
					AUDIT_POLL_MIGRATION,
					DELEGATION_ROOT_MIGRATION,
					TITLE_TRGM_MIGRATION,
				],
			});
			expect(result.applied).toEqual([
				AUDIT_POLL_MIGRATION,
				DELEGATION_ROOT_MIGRATION,
				TITLE_TRGM_MIGRATION,
			]);
			const receipts = result.migrations.flatMap((m) => m.statements);
			expect(receipts.map((r) => r.outcome)).toEqual([
				"created",
				"created",
				"created",
				"created",
			]);
			const extReceipt = receipts.find((r) => r.kind === "extension");
			expect(extReceipt).toMatchObject({
				kind: "extension",
				name: "pg_trgm",
				schema: "public",
				version: "1.6",
				outcome: "created",
			});
			for (const receipt of receipts.filter((r) => r.kind === "index")) {
				expect(receipt.ready).toBe(true);
				expect(receipt.valid).toBe(true);
				expect(receipt.live).toBe(true);
				expect(receipt.def).toContain("CREATE INDEX");
			}
			// Digests match the pinned reviewed digests, and deferred 062012 is untouched.
			for (const m of result.migrations) {
				expect(m.sha256).toBe(
					REVIEWED_ADDITIVE_MIGRATIONS[m.migration]!.sha256,
				);
			}
			const ledger = await engine.query(
				`SELECT name FROM core_copy_migrations ORDER BY name`,
			);
			expect(ledger.rows.map((r) => r.name)).toEqual([
				AUDIT_POLL_MIGRATION,
				DELEGATION_ROOT_MIGRATION,
				TITLE_TRGM_MIGRATION,
			]);
			const created = await engine.query(
				`SELECT indexname FROM pg_indexes
				WHERE indexname IN (
					'idx_work_items_delegation_root',
					'idx_audit_delivery_outbox_timestamp_id',
					'idx_work_items_title_trgm'
				)
				ORDER BY indexname`,
			);
			expect(created.rows.map((r) => r.indexname)).toEqual([
				"idx_audit_delivery_outbox_timestamp_id",
				"idx_work_items_delegation_root",
				"idx_work_items_title_trgm",
			]);
			// Replay re-validates every ledgered asset against live catalogs.
			const again = await applySchema(query, {
				only: [
					AUDIT_POLL_MIGRATION,
					DELEGATION_ROOT_MIGRATION,
					TITLE_TRGM_MIGRATION,
				],
			});
			expect(again.applied).toHaveLength(0);
			expect(again.alreadyApplied).toBe(3);
			expect(
				again.migrations.flatMap((m) => m.statements).map((s) => s.outcome),
			).toEqual(["verified", "verified", "verified", "verified"]);

			// If a previously ledgered index disappears, replay fails closed.
			await engine.exec(`DROP INDEX idx_work_items_title_trgm`);
			await expect(
				applySchema(query, { only: [TITLE_TRGM_MIGRATION] }),
			).rejects.toThrow(/is absent/);

			// If a previously ledgered extension has the wrong version, replay fails closed.
			const wrongVersionQuery: PgQuery = async (sql, params) => {
				if (sql.includes("FROM pg_extension")) {
					return {
						rows: [{ name: "pg_trgm", schema: "public", version: "1.5" }],
					};
				}
				return query(sql, params);
			};
			await expect(
				applySchema(wrongVersionQuery, { only: [TITLE_TRGM_MIGRATION] }),
			).rejects.toThrow(/approved identity\/version/);
		} finally {
			await engine.close();
		}
	});

	test("scoped apply refuses unreviewed migrations and digest mismatches before any DDL", async () => {
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			await rolloutTables(engine);
			const query = pgliteQuery(engine);
			// Deferred mixed migration is refused before any DDL.
			await expect(
				applySchema(query, {
					only: [AUDIT_POLL_MIGRATION, MIXED_MIGRATION],
				}),
			).rejects.toThrow(/not in the reviewed additive allowlist/);
			// Even a pure CREATE INDEX migration not in REVIEWED_ADDITIVE_MIGRATIONS is refused.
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
			// Nothing ran: the ledger was never created, no index was created, and nothing was dropped.
			const ledger = await engine.query(
				`SELECT to_regclass('core_copy_migrations') AS t`,
			);
			expect(ledger.rows[0]!.t).toBeNull();
			const indexes = await engine.query(
				`SELECT indexname FROM pg_indexes WHERE indexname = 'idx_audit_delivery_outbox_timestamp_id'`,
			);
			expect(indexes.rows).toHaveLength(0);
			const kept = await engine.query(
				`SELECT indexname FROM pg_indexes WHERE indexname = 'idx_survives'`,
			);
			expect(kept.rows).toHaveLength(1);
		} finally {
			await engine.close();
		}
	});

	test("scoped apply rejects unknown migration names", async () => {
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			await expect(
				applySchema(pgliteQuery(engine), {
					only: ["20269999999999_not_a_migration"],
				}),
			).rejects.toThrow(/no certified migration/);
		} finally {
			await engine.close();
		}
	});

	test("scoped apply preserves a healthy existing index and ledgers truthfully", async () => {
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			await rolloutTables(engine);
			await engine.exec(
				`CREATE INDEX "idx_work_items_delegation_root" ON "work_items" ("org_id","delegation_root_id") WHERE "delegation_root_id" IS NOT NULL`,
			);
			const result = await applySchema(pgliteQuery(engine), {
				only: [DELEGATION_ROOT_MIGRATION],
			});
			expect(result.applied).toEqual([DELEGATION_ROOT_MIGRATION]);
			expect(result.migrations[0]!.statements[0]!.outcome).toBe("preserved");
			const ledger = await engine.query(
				`SELECT name FROM core_copy_migrations`,
			);
			expect(ledger.rows.map((r) => r.name)).toEqual([
				DELEGATION_ROOT_MIGRATION,
			]);
		} finally {
			await engine.close();
		}
	});

	test("scoped apply fails closed on a wrong same-name index without dropping it", async () => {
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			await rolloutTables(engine);
			await engine.exec(
				`CREATE INDEX "idx_work_items_delegation_root" ON "work_items" ("org_id")`,
			);
			await expect(
				applySchema(pgliteQuery(engine), {
					only: [DELEGATION_ROOT_MIGRATION],
				}),
			).rejects.toThrow(/different definition/);
			const kept = await engine.query(
				`SELECT indexname, indexdef FROM pg_indexes WHERE indexname = 'idx_work_items_delegation_root'`,
			);
			expect(kept.rows).toHaveLength(1);
			expect(String(kept.rows[0]!.indexdef)).toContain("(org_id)");
			const ledger = await engine.query(
				`SELECT count(*)::int AS n FROM core_copy_migrations`,
			);
			expect((ledger.rows[0] as { n: number }).n).toBe(0);
		} finally {
			await engine.close();
		}
	});

	test("scoped apply fails closed on swapped alphabet and wrong expression for trigram index", async () => {
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			await rolloutTables(engine);
			await engine.exec(`CREATE EXTENSION IF NOT EXISTS pg_trgm;`);
			// Swapped alphabet: uppercase/lowercase arguments reversed.
			await engine.exec(
				`CREATE INDEX "idx_work_items_title_trgm" ON "work_items" USING gin (translate("title", 'abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') gin_trgm_ops)`,
			);
			await expect(
				applySchema(pgliteQuery(engine), { only: [TITLE_TRGM_MIGRATION] }),
			).rejects.toThrow(/different definition/);
			const ledgerAfterSwap = await engine.query(
				`SELECT count(*)::int AS n FROM core_copy_migrations`,
			);
			expect((ledgerAfterSwap.rows[0] as { n: number }).n).toBe(0);

			// Wrong same-name expression (lower(title) instead of translate(...)).
			await engine.exec(`DROP INDEX "idx_work_items_title_trgm"`);
			await engine.exec(
				`CREATE INDEX "idx_work_items_title_trgm" ON "work_items" USING gin (lower("title") gin_trgm_ops)`,
			);
			await expect(
				applySchema(pgliteQuery(engine), { only: [TITLE_TRGM_MIGRATION] }),
			).rejects.toThrow(/different definition/);
			const ledgerAfterExpr = await engine.query(
				`SELECT count(*)::int AS n FROM core_copy_migrations`,
			);
			expect((ledgerAfterExpr.rows[0] as { n: number }).n).toBe(0);

			// Different opclass / unowned opclass (even if def/exprs strings match).
			const baseQuery = pgliteQuery(engine);
			const wrongOpclassQuery: PgQuery = async (sql, params) => {
				if (sql.includes("FROM pg_index")) {
					return {
						rows: [
							{
								schema: "public",
								name: "idx_work_items_title_trgm",
								table_schema: "public",
								table_name: "work_items",
								method: "gin",
								is_unique: false,
								ready: true,
								valid: true,
								live: true,
								def: "CREATE INDEX idx_work_items_title_trgm ON public.work_items USING gin (translate(title, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'::text, 'abcdefghijklmnopqrstuvwxyz'::text) gin_trgm_ops)",
								exprs:
									"translate(title, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'::text, 'abcdefghijklmnopqrstuvwxyz'::text)",
								pred: null,
								keys: [
									{
										pos: 1,
										attnum: 0,
										column: null,
										opclass: "gin_trgm_ops",
										opclassSchema: "public",
										extension: null,
										extensionVersion: null,
									},
								],
							},
						],
					};
				}
				return baseQuery(sql, params);
			};
			await expect(
				applySchema(wrongOpclassQuery, { only: [TITLE_TRGM_MIGRATION] }),
			).rejects.toThrow(/opclass\/ownership mismatch/);
		} finally {
			await engine.close();
		}
	});

	test("scoped apply fails closed on an invalid or not-live same-name index", async () => {
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			await rolloutTables(engine);
			await engine.exec(
				`CREATE INDEX "idx_work_items_delegation_root" ON "work_items" ("org_id","delegation_root_id") WHERE "delegation_root_id" IS NOT NULL`,
			);
			const baseQuery = pgliteQuery(engine);
			const query: PgQuery = async (sql, params) => {
				if (sql.includes("FROM pg_index"))
					return {
						rows: [
							{
								schema: "public",
								name: "idx_work_items_delegation_root",
								table_schema: "public",
								table_name: "work_items",
								method: "btree",
								is_unique: false,
								ready: false,
								valid: false,
								live: true,
								def: "CREATE INDEX idx_work_items_delegation_root ON public.work_items USING btree (org_id, delegation_root_id) WHERE (delegation_root_id IS NOT NULL)",
								exprs: null,
								pred: "(delegation_root_id IS NOT NULL)",
								keys: [],
							},
						],
					};
				return baseQuery(sql, params);
			};
			await expect(
				applySchema(query, { only: [DELEGATION_ROOT_MIGRATION] }),
			).rejects.toThrow(/not usable/);
			const ledger = await engine.query(
				`SELECT count(*)::int AS n FROM core_copy_migrations`,
			);
			expect((ledger.rows[0] as { n: number }).n).toBe(0);
		} finally {
			await engine.close();
		}
	});

	test("scoped apply refuses while an index build is in progress", async () => {
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			await rolloutTables(engine);
			const baseQuery = pgliteQuery(engine);
			const query: PgQuery = async (sql, params) => {
				if (sql.includes("FROM pg_stat_progress_create_index"))
					return {
						rows: [
							{
								index_name: "idx_work_items_delegation_root",
								schema: "public",
								phase: "building index",
							},
						],
					};
				return baseQuery(sql, params);
			};
			await expect(
				applySchema(query, { only: [DELEGATION_ROOT_MIGRATION] }),
			).rejects.toThrow(/already in progress/);
		} finally {
			await engine.close();
		}
	});

	test("ordinary and scoped schema paths share the Hyperdrive-safe lock and retry lock waits", async () => {
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			await rolloutTables(engine);
			const baseQuery = pgliteQuery(engine);

			// While a scoped lock is held, both another scoped call and an ordinary call fail closed with 409.
			await withSchemaRolloutLock(baseQuery, "scoped", async () => {
				await expect(
					applySchema(baseQuery, { only: [AUDIT_POLL_MIGRATION] }),
				).rejects.toThrow(/holds the lease/);
				await expect(
					applySchema(baseQuery, { migrations: [] }),
				).rejects.toThrow(/holds the lease/);
			});

			// While an ordinary lock is held, a scoped call fails closed with 409.
			await withSchemaRolloutLock(baseQuery, "ordinary", async () => {
				await expect(
					applySchema(baseQuery, { only: [AUDIT_POLL_MIGRATION] }),
				).rejects.toThrow(/holds the lease/);
			});

			let failOnce = true;
			const query: PgQuery = async (sql, params) => {
				if (
					failOnce &&
					sql.includes('CREATE INDEX "idx_audit_delivery_outbox_timestamp_id"')
				) {
					failOnce = false;
					throw Object.assign(
						new Error("canceling statement due to lock timeout"),
						{ code: "55P03" },
					);
				}
				return baseQuery(sql, params);
			};
			const result = await applySchema(query, {
				only: [AUDIT_POLL_MIGRATION],
				wait: noWait,
			});
			expect(result.applied).toEqual([AUDIT_POLL_MIGRATION]);
			expect(result.migrations[0]!.statements[0]!.retries).toBe(1);
			const created = await engine.query(
				`SELECT indexname FROM pg_indexes WHERE indexname = 'idx_audit_delivery_outbox_timestamp_id'`,
			);
			expect(created.rows).toHaveLength(1);
		} finally {
			await engine.close();
		}
	});

	test("expiry alone cannot admit a second caller while a first DDL statement is still running", async () => {
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			await rolloutTables(engine);
			const baseQuery = pgliteQuery(engine);

			let markDdlStarted!: () => void;
			const ddlStarted = new Promise<void>((resolve) => {
				markDdlStarted = resolve;
			});
			let releaseDdl!: () => void;
			const ddlGate = new Promise<void>((resolve) => {
				releaseDdl = resolve;
			});

			const firstCallerQuery: PgQuery = async (sql, params) => {
				if (
					sql.includes('CREATE INDEX "idx_audit_delivery_outbox_timestamp_id"')
				) {
					markDdlStarted();
					await ddlGate;
				}
				return baseQuery(sql, params);
			};

			const firstRun = applySchema(firstCallerQuery, {
				only: [AUDIT_POLL_MIGRATION],
				leaseTtlMs: 1_000,
			});

			await ddlStarted;

			// Simulate elapsed time past the lease expiry while the first DDL statement is still in flight.
			await engine.query(
				`UPDATE core_copy_schema_locks
				SET expires_at = now() - interval '10 minutes'
				WHERE lock_name = $1`,
				[SCHEMA_LOCK_NAME],
			);

			const inspected = await inspectSchemaRolloutLock(baseQuery);
			expect(inspected.lock).not.toBeNull();
			expect(inspected.lock?.expired).toBe(true);
			expect(inspected.lock?.mode).toBe("scoped");

			// Second callers (both scoped and ordinary) must be rejected even after expiry.
			await expect(
				applySchema(baseQuery, { only: [DELEGATION_ROOT_MIGRATION] }),
			).rejects.toThrow(/automatic takeover on elapsed time is disabled/);
			await expect(applySchema(baseQuery, { migrations: [] })).rejects.toThrow(
				/automatic takeover on elapsed time is disabled/,
			);

			// Second caller ran zero DDL and wrote nothing to the ledger.
			const secondIndex = await engine.query(
				`SELECT indexname FROM pg_indexes WHERE indexname = 'idx_work_items_delegation_root'`,
			);
			expect(secondIndex.rows).toHaveLength(0);
			const midLedger = await engine.query(
				`SELECT count(*)::int AS n FROM core_copy_migrations`,
			);
			expect((midLedger.rows[0] as { n: number }).n).toBe(0);

			// Allow the first long-running DDL statement to complete; it still owns the lock,
			// renews/ledgers cleanly after expiry, and releases the lock on exit.
			releaseDdl();
			const firstResult = await firstRun;
			expect(firstResult.applied).toEqual([AUDIT_POLL_MIGRATION]);

			const afterFirst = await inspectSchemaRolloutLock(baseQuery);
			expect(afterFirst.lock).toBeNull();

			// Once the first caller finishes and releases the lock, a subsequent caller succeeds.
			const secondResult = await applySchema(baseQuery, {
				only: [DELEGATION_ROOT_MIGRATION],
			});
			expect(secondResult.applied).toEqual([DELEGATION_ROOT_MIGRATION]);
		} finally {
			await engine.close();
		}
	});

	test("explicit owner recovery requires verified quiescence and matching ownerId", async () => {
		expect(
			parseSchemaLockReleaseBody(
				JSON.stringify({ ownerId: "crashed-owner", verifiedQuiescent: true }),
			),
		).toEqual({ ownerId: "crashed-owner", verifiedQuiescent: true });

		for (const raw of [
			"",
			"{bad",
			"null",
			"{}",
			JSON.stringify({ ownerId: "crashed-owner" }),
			JSON.stringify({ ownerId: "crashed-owner", verifiedQuiescent: false }),
			JSON.stringify({ ownerId: " ", verifiedQuiescent: true }),
			JSON.stringify({
				ownerId: "crashed-owner",
				verifiedQuiescent: true,
				extra: 1,
			}),
		]) {
			expect(() => parseSchemaLockReleaseBody(raw)).toThrow(RolloutError);
		}

		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			await rolloutTables(engine);
			const baseQuery = pgliteQuery(engine);

			await engine.exec(`CREATE TABLE IF NOT EXISTS core_copy_schema_locks (
				lock_name text PRIMARY KEY,
				owner_id text NOT NULL,
				mode text NOT NULL,
				acquired_at timestamptz NOT NULL DEFAULT now(),
				expires_at timestamptz NOT NULL
			)`);
			await engine.query(
				`INSERT INTO core_copy_schema_locks (lock_name, owner_id, mode, acquired_at, expires_at)
				VALUES ($1, 'crashed-owner', 'scoped', now() - interval '15 minutes', now() - interval '10 minutes')`,
				[SCHEMA_LOCK_NAME],
			);

			// Expiry alone never transfers the lock to another caller.
			await expect(
				applySchema(baseQuery, { only: [AUDIT_POLL_MIGRATION] }),
			).rejects.toThrow(/automatic takeover on elapsed time is disabled/);

			// Recovery refuses while an index build is still active in Postgres.
			const activeIndexQuery: PgQuery = async (sql, params) => {
				if (sql.includes("FROM pg_stat_progress_create_index")) {
					return {
						rows: [
							{
								schema: "public",
								index_name: "idx_work_items_title_trgm",
								phase: "building index",
							},
						],
					};
				}
				return baseQuery(sql, params);
			};
			await expect(
				releaseSchemaRolloutLock(activeIndexQuery, {
					ownerId: "crashed-owner",
					verifiedQuiescent: true,
				}),
			).rejects.toThrow(/CREATE INDEX build is still active/);

			// Recovery refuses while another backend is still running schema DDL.
			const activeDdlQuery: PgQuery = async (sql, params) => {
				if (sql.includes("FROM pg_stat_activity")) {
					return {
						rows: [
							{
								pid: 4242,
								state: "active",
								query:
									"CREATE INDEX CONCURRENTLY idx_work_items_title_trgm ON work_items ...",
							},
						],
					};
				}
				return baseQuery(sql, params);
			};
			await expect(
				releaseSchemaRolloutLock(activeDdlQuery, {
					ownerId: "crashed-owner",
					verifiedQuiescent: true,
				}),
			).rejects.toThrow(/schema DDL is still active/);

			// Recovery refuses if the requested ownerId does not match the lock holder.
			await expect(
				releaseSchemaRolloutLock(baseQuery, {
					ownerId: "wrong-owner",
					verifiedQuiescent: true,
				}),
			).rejects.toThrow(/held by a different owner/);

			// Once quiescence is verified and ownerId matches, explicit recovery releases the lock.
			const released = await releaseSchemaRolloutLock(baseQuery, {
				ownerId: "crashed-owner",
				verifiedQuiescent: true,
			});
			expect(released).toMatchObject({
				released: true,
				ownerId: "crashed-owner",
				mode: "scoped",
			});

			// Releasing again when no lock exists is a safe no-op.
			expect(
				await releaseSchemaRolloutLock(baseQuery, {
					ownerId: "crashed-owner",
					verifiedQuiescent: true,
				}),
			).toEqual({ released: false, reason: "no_lock" });

			// Subsequent rollout now acquires the lock and succeeds.
			const result = await applySchema(baseQuery, {
				only: [AUDIT_POLL_MIGRATION],
			});
			expect(result.applied).toEqual([AUDIT_POLL_MIGRATION]);
		} finally {
			await engine.close();
		}
	});

	test("active DDL regex matches real Postgres DDL and conditional release refuses fresh or concurrently renewed holders", async () => {
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			await rolloutTables(engine);
			const baseQuery = pgliteQuery(engine);

			// Exercise PostgreSQL's own POSIX regex engine against ACTIVE_DDL_QUERY_PATTERN.
			const ddlQueries = [
				"ALTER TABLE demo ADD COLUMN sample integer",
				"-- leading comment\nALTER TABLE demo ADD COLUMN sample integer",
				"/* block comment */ ALTER TABLE demo ADD COLUMN sample integer",
				"CREATE INDEX CONCURRENTLY idx_work_items_title_trgm ON work_items USING gin (title)",
				"CREATE UNIQUE INDEX idx_example ON public.demo (id)",
				`BEGIN; SET LOCAL lock_timeout = '10000ms'; CREATE INDEX "idx_audit_delivery_outbox_timestamp_id" ON "audit_delivery_outbox" USING btree ("timestamp","id"); COMMIT;`,
				"SET lock_timeout = '5s'; ALTER TABLE demo ADD COLUMN x text",
				"CREATE EXTENSION IF NOT EXISTS pg_trgm",
				"CREATE TABLE demo (id int)",
				"DROP INDEX idx_example",
				"REINDEX TABLE work_items",
			];
			for (const sql of ddlQueries) {
				const res = await engine.query<{ matched: boolean }>(
					`SELECT $1 ~* $2 AS matched`,
					[sql, ACTIVE_DDL_QUERY_PATTERN],
				);
				expect(res.rows[0]?.matched).toBe(true);
			}

			const nonDdlQueries = [
				"SELECT * FROM work_items",
				"SELECT 'ALTER TABLE demo ADD COLUMN sample integer'",
				"UPDATE core_copy_schema_locks SET expires_at = now() WHERE lock_name = 'x'",
				"DELETE FROM core_copy_schema_locks WHERE lock_name = 'x'",
				"REINDEXX TABLE demo",
			];
			for (const sql of nonDdlQueries) {
				const res = await engine.query<{ matched: boolean }>(
					`SELECT $1 ~* $2 AS matched`,
					[sql, ACTIVE_DDL_QUERY_PATTERN],
				);
				expect(res.rows[0]?.matched).toBe(false);
			}

			await engine.exec(`CREATE TABLE IF NOT EXISTS core_copy_schema_locks (
				lock_name text PRIMARY KEY,
				owner_id text NOT NULL,
				mode text NOT NULL,
				acquired_at timestamptz NOT NULL DEFAULT now(),
				expires_at timestamptz NOT NULL
			)`);

			// 1. Fresh (non-expired) lock must be refused even when quiescent.
			await engine.query(
				`INSERT INTO core_copy_schema_locks (lock_name, owner_id, mode, acquired_at, expires_at)
				VALUES ($1, 'active-owner', 'scoped', now(), now() + interval '5 minutes')`,
				[SCHEMA_LOCK_NAME],
			);
			await expect(
				releaseSchemaRolloutLock(baseQuery, {
					ownerId: "active-owner",
					verifiedQuiescent: true,
				}),
			).rejects.toThrow(/still holds an active lease/);
			expect((await inspectSchemaRolloutLock(baseQuery)).lock?.ownerId).toBe(
				"active-owner",
			);

			// 2. Concurrent renewal race: lock appears expired during preflight read,
			// but the owner renews right before the conditional DELETE executes.
			await engine.query(
				`UPDATE core_copy_schema_locks
				SET expires_at = now() - interval '10 minutes'
				WHERE lock_name = $1`,
				[SCHEMA_LOCK_NAME],
			);
			let renewedBeforeDelete = false;
			const racingRenewQuery: PgQuery = async (sql, params) => {
				if (
					!renewedBeforeDelete &&
					sql.includes("DELETE FROM core_copy_schema_locks")
				) {
					renewedBeforeDelete = true;
					await baseQuery(
						`UPDATE core_copy_schema_locks
						SET expires_at = now() + interval '5 minutes'
						WHERE lock_name = $1 AND owner_id = $2`,
						[SCHEMA_LOCK_NAME, "active-owner"],
					);
				}
				return baseQuery(sql, params);
			};
			await expect(
				releaseSchemaRolloutLock(racingRenewQuery, {
					ownerId: "active-owner",
					verifiedQuiescent: true,
				}),
			).rejects.toThrow(/still holds an active lease/);
			expect(renewedBeforeDelete).toBe(true);
			const afterRace = await inspectSchemaRolloutLock(baseQuery);
			expect(afterRace.lock?.ownerId).toBe("active-owner");
			expect(afterRace.lock?.expired).toBe(false);

			// 3. Once genuinely expired and quiescent, release succeeds.
			await engine.query(
				`UPDATE core_copy_schema_locks
				SET expires_at = now() - interval '10 minutes'
				WHERE lock_name = $1`,
				[SCHEMA_LOCK_NAME],
			);
			const released = await releaseSchemaRolloutLock(baseQuery, {
				ownerId: "active-owner",
				verifiedQuiescent: true,
			});
			expect(released).toMatchObject({
				released: true,
				ownerId: "active-owner",
				mode: "scoped",
			});
			expect((await inspectSchemaRolloutLock(baseQuery)).lock).toBeNull();
		} finally {
			await engine.close();
		}
	});

	test("copy resumes from its checkpoint after a D1 overload", async () => {
		const sqlite = seedSource(1100);
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			await targetSchema(engine);
			// Prepare #1 is the high-water probe, #2 the page-size probe, #3 the
			// first page read; fail the second page read so exactly one page is
			// checkpointed.
			const source = d1Port(sqlite, 4);
			const store = new ProgressStore(memoryStore());
			const ports: CopyPorts = {
				readD1: source.readD1,
				query: pgliteQuery(engine),
				store,
				wait: noWait,
			};

			const first = await copyTable(ports, "organizations");
			expect(first.status).toBe("paused");
			expect(first.done).toBe(false);
			const mid = await engine.query(
				`SELECT count(*)::int AS n FROM organizations`,
			);
			expect((mid.rows[0] as { n: number }).n).toBe(500);
			// The run stays on; the next tick resumes the paused table.
			expect((await store.runState()).mode).toBe("running");

			// Resume with a healthy D1: the checkpoint continues at page 2.
			const resumed = d1Port(sqlite);
			const second = await copyTable(
				{ ...ports, readD1: resumed.readD1 },
				"organizations",
			);
			expect(second.done).toBe(true);
			const done = await engine.query(
				`SELECT count(*)::int AS n FROM organizations`,
			);
			expect((done.rows[0] as { n: number }).n).toBe(1100);

			const verify = await verifyTable(
				{ ...ports, readD1: resumed.readD1 },
				"organizations",
			);
			expect(verify.verified).toBe(true);
			const status = await copyStatus({
				...ports,
				readD1: resumed.readD1,
			});
			const row = status.tables.find((t) => t.table === "organizations");
			expect(row?.status).toBe("verified");
		} finally {
			await engine.close();
			sqlite.close();
		}
	});
	test("insert-only copy keeps rows changed in Postgres and adds missing ones", async () => {
		const sqlite = seedSource(600);
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			await targetSchema(engine);
			// Postgres already holds one source row, changed after the switch.
			const first = (
				sqlite
					.prepare("SELECT id FROM organizations ORDER BY rowid LIMIT 1")
					.get() as {
					id: string;
				}
			).id;
			await engine.query(
				`INSERT INTO organizations (id, name) VALUES ($1, 'changed in postgres')`,
				[first],
			);
			const store = new ProgressStore(memoryStore());
			await store.setInsertOnly(["organizations"]);
			const ports: CopyPorts = {
				readD1: d1Port(sqlite).readD1,
				query: pgliteQuery(engine),
				store,
				wait: noWait,
			};
			const result = await copyTable(ports, "organizations");
			expect(result.done).toBe(true);
			const kept = await engine.query(
				`SELECT name FROM organizations WHERE id = $1`,
				[first],
			);
			expect((kept.rows[0] as { name: string }).name).toBe(
				"changed in postgres",
			);
			const all = await engine.query(
				`SELECT count(*)::int AS n FROM organizations`,
			);
			expect((all.rows[0] as { n: number }).n).toBe(600);
			expect((await verifyTable(ports, "organizations")).verified).toBe(true);
		} finally {
			await engine.close();
			sqlite.close();
		}
	});
	test("delta copies rows added and rows updated after the first copy", async () => {
		const sqlite = seedSource(600);
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			await targetSchema(engine);
			const store = new ProgressStore(memoryStore());
			const ports: CopyPorts = {
				readD1: d1Port(sqlite).readD1,
				query: pgliteQuery(engine),
				store,
				wait: noWait,
			};
			expect((await copyTable(ports, "organizations")).done).toBe(true);
			// After the copy: one row changes, one is added.
			sqlite.exec(
				`UPDATE organizations SET name = 'renamed', updated_at = '2026-11-27T13:00:00.000Z' WHERE id = 'org-7'`,
			);
			sqlite.exec(
				`INSERT INTO organizations VALUES ('org-new','New','org-new','team','t-new',NULL,'d',1,'{}','{}','2026-11-27T13:00:00.000Z','2026-11-27T13:00:00.000Z')`,
			);
			await startDelta(ports, {
				since: "2026-11-27T05:00:00.000Z",
				recentSince: "2026-11-20T00:00:00.000Z",
			});
			const delta = await deltaTable(ports, "organizations");
			expect(delta.status).toBe("done");
			expect(delta.phases.map((p) => p.kind)).toEqual(["new", "updated"]);
			const renamed = await engine.query(
				`SELECT name FROM organizations WHERE id = 'org-7'`,
			);
			expect((renamed.rows[0] as { name: string }).name).toBe("renamed");
			const all = await engine.query(
				`SELECT count(*)::int AS n FROM organizations`,
			);
			expect((all.rows[0] as { n: number }).n).toBe(601);

			// After the switch: the product changes org-7 in Postgres, D1 still
			// gets a late row, and a second insert-only delta adds only that row.
			await engine.query(
				`UPDATE organizations SET name = 'changed in postgres' WHERE id = 'org-7'`,
			);
			sqlite.exec(
				`UPDATE organizations SET name = 'stale d1', updated_at = '2026-11-27T14:00:00.000Z' WHERE id = 'org-7'`,
			);
			sqlite.exec(
				`INSERT INTO organizations VALUES ('org-late','Late','org-late','team','t-late',NULL,'d',1,'{}','{}','2026-11-27T14:00:00.000Z','2026-11-27T14:00:00.000Z')`,
			);
			await store.setInsertOnly("all");
			await startDelta(ports, {
				since: "2026-11-27T05:00:00.000Z",
				recentSince: "2026-11-20T00:00:00.000Z",
			});
			expect((await deltaTable(ports, "organizations")).status).toBe("done");
			const kept = await engine.query(
				`SELECT name FROM organizations WHERE id = 'org-7'`,
			);
			expect((kept.rows[0] as { name: string }).name).toBe(
				"changed in postgres",
			);
			const after = await engine.query(
				`SELECT count(*)::int AS n FROM organizations`,
			);
			expect((after.rows[0] as { n: number }).n).toBe(602);
		} finally {
			await engine.close();
			sqlite.close();
		}
	});
	test("rollback replay writes captured Postgres changes back into D1 in order", async () => {
		const sqlite = seedSource(3);
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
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
			const store = new ProgressStore(memoryStore());
			const d1 = createD1Facade(sqlite);
			const ports = {
				query: pgliteQuery(engine),
				store,
				writeD1: async (
					statements: { sql: string; params: (string | number | null)[] }[],
				) => {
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
			const names = sqlite
				.prepare(`SELECT id, name, features FROM organizations ORDER BY id`)
				.all();
			expect(names).toEqual([
				{ id: "org-1", name: "renamed on pg", features: '{"plan":"pro"}' },
				{ id: "org-3", name: "Org 3", features: '{"plan":"pro","seat":3}' },
				{ id: "org-new", name: "New", features: '{"plan":"pro"}' },
			]);
			// Replaying again from the stored cursor does nothing.
			expect((await replayChanges(ports)).applied).toBe(0);
		} finally {
			await engine.close();
			sqlite.close();
		}
	});

	test("manageCaptureTriggers updates one table per transaction in canonical order and retries lock timeouts", async () => {
		const engine = new PGlite({ extensions: { pg_trgm } });
		try {
			await engine.exec(`
				CREATE TABLE work_items (id text PRIMARY KEY);
				CREATE TABLE organizations (id text PRIMARY KEY);
				CREATE TABLE cutover_changes (
					id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
					table_name text NOT NULL,
					operation text NOT NULL,
					"row" jsonb NOT NULL,
					changed_at timestamptz DEFAULT now() NOT NULL
				);
				CREATE FUNCTION cutover_capture() RETURNS trigger LANGUAGE plpgsql AS $fn$
				BEGIN
					INSERT INTO cutover_changes (table_name, operation, "row")
					VALUES (TG_TABLE_NAME, TG_OP, to_jsonb(COALESCE(NEW, OLD)));
					RETURN COALESCE(NEW, OLD);
				END;
				$fn$;
			`);
			const baseQuery = pgliteQuery(engine);
			const ddlLog: string[] = [];
			let failWorkItemsOnce = true;
			const query: PgQuery = async (sql, params) => {
				if (sql.startsWith("BEGIN;")) {
					ddlLog.push(sql);
					if (
						failWorkItemsOnce &&
						sql.includes(
							'DROP TRIGGER IF EXISTS cutover_capture ON "public"."work_items"',
						)
					) {
						failWorkItemsOnce = false;
						throw Object.assign(
							new Error("canceling statement due to lock timeout"),
							{
								code: "55P03",
							},
						);
					}
				}
				return baseQuery(sql, params);
			};

			const attached = await manageCaptureTriggers(query, "attach", {
				lockTimeoutMs: 250,
				wait: noWait,
			});
			expect(attached).toEqual({ action: "attach", updated: 2, retries: 0 });
			expect(ddlLog).toEqual([
				`BEGIN; SET LOCAL lock_timeout = '250ms'; CREATE OR REPLACE TRIGGER cutover_capture AFTER INSERT OR UPDATE OR DELETE ON "public"."organizations" FOR EACH ROW EXECUTE FUNCTION cutover_capture(); COMMIT;`,
				`BEGIN; SET LOCAL lock_timeout = '250ms'; CREATE OR REPLACE TRIGGER cutover_capture AFTER INSERT OR UPDATE OR DELETE ON "public"."work_items" FOR EACH ROW EXECUTE FUNCTION cutover_capture(); COMMIT;`,
			]);

			const attachedCount = await baseQuery(
				`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'cutover_capture' AND NOT tgisinternal`,
				[],
			);
			expect(attachedCount.rows[0]?.n).toBe(2);

			ddlLog.length = 0;
			const detached = await manageCaptureTriggers(query, "detach", {
				lockTimeoutMs: 250,
				maxAttempts: 2,
				wait: noWait,
			});
			expect(detached).toEqual({ action: "detach", updated: 2, retries: 1 });
			expect(ddlLog).toEqual([
				`BEGIN; SET LOCAL lock_timeout = '250ms'; DROP TRIGGER IF EXISTS cutover_capture ON "public"."organizations"; COMMIT;`,
				`BEGIN; SET LOCAL lock_timeout = '250ms'; DROP TRIGGER IF EXISTS cutover_capture ON "public"."work_items"; COMMIT;`,
				`BEGIN; SET LOCAL lock_timeout = '250ms'; DROP TRIGGER IF EXISTS cutover_capture ON "public"."work_items"; COMMIT;`,
			]);

			const detachedCount = await baseQuery(
				`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'cutover_capture' AND NOT tgisinternal`,
				[],
			);
			expect(detachedCount.rows[0]?.n).toBe(0);
		} finally {
			await engine.close();
		}
	});
});
