import { afterAll, describe, expect, test } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { PgQuery } from "../../../scripts/db/core-copy-types.ts";
import {
	copyPostgresServer,
	type CopyPostgresFixture,
} from "./postgres-fixture";
import { applySchema } from "./schema-apply.ts";
import {
	apiMigrationManifest,
	apiMigrationSource,
	coreCopyMigrationSource,
} from "../scripts/generate-migrations.ts";
import { CORE_COPY_MIGRATIONS } from "./migrations.generated.ts";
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
	parseSchemaRequestBody,
} from "./schema-rollout.ts";
const { withPg, close } = copyPostgresServer();
afterAll(close);

async function ledger(engine: CopyPostgresFixture) {
	const rows = await engine.query<{ name: string }>(
		"SELECT name FROM core_copy_migrations ORDER BY name",
	);
	return rows.rows.map(({ name }) => name);
}

async function rows(engine: CopyPostgresFixture, sql: string) {
	return (await engine.query<Record<string, unknown>>(sql)).rows;
}

const AUDIT_POLL_MIGRATION = "20261129095736_audit-delivery-outbox-poll-order";
const MIXED_MIGRATION = "20261129062012_work_items_delegation_root_index";
const DROP_TABLES_MIGRATION =
	"20261129124101_drop_approval_simulation_dependency_tables";
const CATALOG_SEARCH_DROP_MIGRATION =
	"20261210200213_drop-superseded-catalog-search-indexes";
const ARCHIVE_VIEW_MIGRATION = "20261209093906_archive-lake-work-completions";
const AUDIT_POLL_INDEX =
	'CREATE INDEX "idx_audit_delivery_outbox_timestamp_id"';
function migrationsNamed(name: string) {
	return CORE_COPY_MIGRATIONS.filter((migration) => migration.name === name);
}

describe("core-copy worker", () => {
	test("generated migrations match the source schemas", () => {
		const read = (path: string | URL) =>
			readFileSync(path instanceof URL ? fileURLToPath(path) : path, "utf8");
		expect(coreCopyMigrationSource()).toBe(
			read(new URL("./migrations.generated.ts", import.meta.url)),
		);
		expect(apiMigrationSource()).toBe(read(apiMigrationManifest));
	});

	test("POST /schema request parser fails closed on malformed JSON, null, and invalid shapes", () => {
		expect(parseSchemaRequestBody("")).toEqual({});
		expect(parseSchemaRequestBody('{"deferredOnly":["held"]}')).toEqual({
			deferredOnly: ["held"],
		});
		for (const raw of [
			"null",
			"{bad json",
			"[]",
			'{"only":["reviewed"]}',
			'{"deferredOnly":[]}',
			'{"deferredOnly":["held","held"]}',
			'{"deferredOnly":["held"],"extra":true}',
			'{"deferredOnly":["held"],"allowDeferred":["held"]}',
			'{"regularOnly":false}',
		]) {
			expect(() => parseSchemaRequestBody(raw)).toThrow(
				expect.objectContaining({ status: 400 }),
			);
		}
	});

	test("deferred drops wait for every regular migration and explicit authorization", async () => {
		await withPg(async (engine) => {
			const query = engine.query;
			const deferred = { deferredOnly: [DROP_TABLES_MIGRATION] };
			// A deferred drop never runs ahead of a pending regular migration.
			await expect(applySchema(query, deferred)).rejects.toThrow(
				/regular migration\(s\) are pending/,
			);
			await expect(
				applySchema(query, { allowDeferred: [MIXED_MIGRATION] }),
			).rejects.toThrow(DROP_TABLES_MIGRATION);
			// Zero DDL ran from migrations: the ledger exists only for inspection.
			expect(await ledger(engine)).toEqual([]);

			// Production made this view by hand with the reader's grants; keep it.
			await engine.exec(`CREATE SCHEMA archive_lake;
				CREATE VIEW archive_lake.work_completions AS SELECT 'hand-made'::text AS marker;`);
			expect(
				(await applySchema(query, { regularOnly: true })).applied,
			).toContain(ARCHIVE_VIEW_MIGRATION);
			expect(
				await rows(engine, "SELECT * FROM archive_lake.work_completions"),
			).toEqual([{ marker: "hand-made" }]);
			const table =
				"SELECT to_regclass('tedi_approval_simulations')::text AS name";
			expect(await rows(engine, table)).toEqual([
				{ name: "tedi_approval_simulations" },
			]);
			await applySchema(query, deferred);
			expect(await rows(engine, table)).toEqual([{ name: null }]);
			await expect(applySchema(query, deferred)).rejects.toThrow(/not pending/);
			await expect(applySchema(query)).rejects.toThrow(
				CATALOG_SEARCH_DROP_MIGRATION,
			);

			await applySchema(query, {
				allowDeferred: Object.keys(DEFERRED_BUNDLED_MIGRATIONS),
			});
			expect(await ledger(engine)).toHaveLength(CORE_COPY_MIGRATIONS.length);
		});
	}, 120_000);

	test("API-key JSONB guard repairs spill and validates after an interrupted rollout", async () => {
		await withPg(async (engine) => {
			await engine.exec(`
				CREATE TABLE api_keys (id text PRIMARY KEY, metadata jsonb, scopes jsonb, ip_allowlist jsonb);
				INSERT INTO api_keys (id, metadata) VALUES
					('spill', jsonb_build_object('0', repeat('x', 17000))),
					('notes', jsonb_build_object('notes', repeat('x', 17000)));
			`);
			const query = engine.query;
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
					constraint_name: "api_keys_jsonb_guard",
				});
			}
		});
	});

	test("one lease serializes rollouts and survives expiry while DDL runs", async () => {
		await withPg(async (engine) => {
			await engine.exec(
				`CREATE TABLE audit_delivery_outbox ("timestamp" timestamptz, id text)`,
			);
			const baseQuery = engine.query;
			const migrations = migrationsNamed(AUDIT_POLL_MIGRATION);
			await withSchemaRolloutLock(baseQuery, async () => {
				await expect(applySchema(baseQuery, { migrations })).rejects.toThrow(
					/holds the lease/,
				);
			});

			const ddlStarted = Promise.withResolvers<void>();
			const ddlGate = Promise.withResolvers<void>();
			const firstRun = applySchema(
				async (sql, params) => {
					if (sql.includes(AUDIT_POLL_INDEX)) {
						ddlStarted.resolve();
						await ddlGate.promise;
					}
					return baseQuery(sql, params);
				},
				{ migrations, leaseTtlMs: 1_000 },
			);
			await Promise.race([ddlStarted.promise, firstRun]);
			try {
				await engine.query(
					`UPDATE core_copy_schema_locks
					SET expires_at = now() - interval '10 minutes'
					WHERE lock_name = $1`,
					[SCHEMA_LOCK_NAME],
				);
				await expect(
					applySchema(baseQuery, { migrations: [] }),
				).rejects.toThrow(/automatic takeover on elapsed time is disabled/);
			} finally {
				ddlGate.resolve();
				await firstRun;
			}
			expect(await ledger(engine)).toEqual([AUDIT_POLL_MIGRATION]);
			expect((await inspectSchemaRolloutLock(baseQuery)).lock).toBeNull();
		});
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
			const query = engine.query;
			await engine.exec(`CREATE TABLE core_copy_schema_locks (
				lock_name text PRIMARY KEY, owner_id text NOT NULL, mode text NOT NULL,
				acquired_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL
			)`);
			await engine.query(
				`INSERT INTO core_copy_schema_locks (lock_name, owner_id, mode, expires_at)
				VALUES ($1, $2, 'ordinary', now() + interval '5 minutes')`,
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
				mode: "ordinary",
			});
			expect(await releaseSchemaRolloutLock(query, recovery)).toEqual({
				released: false,
				reason: "no_lock",
			});
			// The active-DDL probe runs this pattern in PostgreSQL's regex engine.
			for (const [sql, matched] of [
				[
					"-- rollout\nBEGIN; SET LOCAL lock_timeout = '5s'; ALTER TABLE demo ADD COLUMN x integer",
					true,
				],
				["CREATE INDEX CONCURRENTLY idx ON work_items USING gin (title)", true],
				["SELECT 'ALTER TABLE demo ADD COLUMN sample integer'", false],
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
});
