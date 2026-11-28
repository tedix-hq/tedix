import { describe, expect, test } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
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
import { manageCaptureTriggers } from "./capture.ts";
import { replayChanges } from "./replay.ts";
import { ProgressStore, type CheckpointStore } from "./store.ts";
import {
	buildCoreCopyPlan,
	coreCopyPlanSource,
} from "../scripts/generate-plan.ts";
import { coreCopyMigrationSource } from "../scripts/generate-migrations.ts";
import { CORE_COPY_MIGRATIONS } from "./migrations.generated.ts";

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

function pgliteQuery(engine: PGlite): PgQuery {
	return async (sql, params) => {
		if (params.length === 0) {
			// Simple protocol like postgres.js sql.unsafe(text): accepts chunks
			// holding several statements and keeps one session's transaction
			// state across BEGIN/COMMIT migration files.
			const results = await engine.exec(sql);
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
		expect(CORE_COPY_MIGRATIONS.length).toBeGreaterThan(0);
	});

	test("plan skips the cutover-excluded tables and keeps keys in columns", () => {
		const names = new Set(coreCopyPlan().map((entry) => entry.table));
		expect(names.has("cms_restore_permits")).toBe(false);
		expect(names.has("cms_restore_fences")).toBe(false);
		for (const entry of coreCopyPlan()) {
			expect(entry.keys.length).toBeGreaterThan(0);
			for (const key of entry.keys) expect(entry.columns).toHaveProperty(key);
		}
		expect(planTable("organizations")?.columns.features).toBe("json");
	});

	test("applySchema is idempotent and records every migration", async () => {
		const engine = new PGlite();
		try {
			const query = pgliteQuery(engine);
			const first = await applySchema(query);
			expect(first.applied).toHaveLength(CORE_COPY_MIGRATIONS.length);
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

	test("copy resumes from its checkpoint after a D1 overload", async () => {
		const sqlite = seedSource(1100);
		const engine = new PGlite();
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
		const engine = new PGlite();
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
		const engine = new PGlite();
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
		const engine = new PGlite();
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
		const engine = new PGlite();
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
