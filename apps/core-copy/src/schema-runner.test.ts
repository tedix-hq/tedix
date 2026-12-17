import { describe, expect, test } from "vite-plus/test";
import { PGlite } from "@electric-sql/pglite";
import type { PgQuery } from "../../../scripts/db/core-copy.ts";
import {
	applyMigrations,
	type ApplyMigrationsOptions,
	type FaultPoint,
	type MigrationFile,
} from "../../../scripts/db/pg-migrations/runner.ts";
import { migrationSha256 } from "../../../scripts/db/pg-migrations/statements.ts";

const BREAK = "\n--> statement-breakpoint\n";

/** One file per runner mode; each holds a write that a replay would duplicate. */
const MANIFEST: MigrationFile[] = [
	{
		name: "0001_transactional",
		sql: [
			`CREATE TABLE notes (body text NOT NULL)`,
			`INSERT INTO notes VALUES ('semi;colon -- not a comment'), (E'it\\'s')`,
			`CREATE INDEX idx_notes_body ON notes (body)`,
		].join(`;${BREAK}`),
	},
	{
		name: "0002_owns_transaction",
		sql: `-- One block, like the hand-written trigger migrations.
BEGIN;
CREATE TABLE audit_log (id bigint GENERATED ALWAYS AS IDENTITY, note text);
CREATE FUNCTION log_note() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
	INSERT INTO audit_log (note) VALUES (NEW.body || ';');
	RETURN NEW;
END;
$fn$;
CREATE TRIGGER notes_log AFTER INSERT ON notes FOR EACH ROW EXECUTE FUNCTION log_note();
INSERT INTO notes VALUES ('from block');
COMMIT;
`,
	},
	{
		name: "0003_concurrent",
		sql: [
			`CREATE TABLE items (id integer PRIMARY KEY, kind text)`,
			`INSERT INTO notes VALUES ('stepwise')`,
			`CREATE INDEX CONCURRENTLY "idx_items_kind" ON "items" ("kind")`,
			`CREATE UNIQUE INDEX CONCURRENTLY idx_items_kind_id ON items (kind, id)`,
			`DROP INDEX CONCURRENTLY IF EXISTS "idx_items_kind"`,
		].join(`;${BREAK}`),
	},
];

function pgliteQuery(engine: PGlite): PgQuery {
	return async (sql, params) => {
		if (params.length === 0) {
			const results = await engine.exec(sql);
			return {
				rows: (results.at(-1)?.rows ?? []) as Record<string, unknown>[],
			};
		}
		const result = await engine.query(sql, params as never[]);
		return { rows: result.rows as Record<string, unknown>[] };
	};
}

async function withPg<T>(run: (engine: PGlite) => Promise<T>): Promise<T> {
	const engine = new PGlite();
	try {
		return await run(engine);
	} finally {
		await engine.close();
	}
}

/** Schema, data and ledgers the runner is responsible for, read from catalogs. */
async function readBack(engine: PGlite) {
	const all = async (sql: string) => (await engine.query(sql)).rows;
	return {
		columns: await all(`SELECT table_name, column_name, data_type, is_nullable
			FROM information_schema.columns
			WHERE table_schema = 'public' AND table_name NOT LIKE 'core_copy_%'
			ORDER BY table_name, ordinal_position`),
		indexes: await all(`SELECT c.relname, pg_get_indexdef(i.indexrelid) AS def,
				i.indisvalid, i.indisready
			FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
			JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = 'public' AND c.relname NOT LIKE 'core_copy_%'
			ORDER BY c.relname`),
		functions: await all(`SELECT proname, prosrc FROM pg_proc
			WHERE pronamespace = 'public'::regnamespace ORDER BY proname`),
		triggers: await all(
			`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY tgname`,
		),
		notes: await all(`SELECT body FROM notes ORDER BY body`),
		auditLog: await all(`SELECT note FROM audit_log ORDER BY note`),
		ledger: await all(
			`SELECT name, sha256 FROM core_copy_migrations ORDER BY name`,
		),
		steps:
			await all(`SELECT name, step, migration_sha256, kind, applied_at IS NOT NULL AS finished
			FROM core_copy_migration_steps ORDER BY name, step`),
		locks: await all(`SELECT lock_name FROM core_copy_schema_locks`),
	};
}

const options = (
	fault?: ApplyMigrationsOptions["fault"],
	migrations = MANIFEST,
): ApplyMigrationsOptions => ({ migrations, deferred: {}, fault });

describe("Postgres migration runner", () => {
	test("an interruption at any point resumes to the same schema without replaying committed work", async () => {
		const points: FaultPoint[] = [];
		const clean = await withPg(async (engine) => {
			const result = await applyMigrations(
				pgliteQuery(engine),
				options((point) => {
					points.push(point);
				}),
			);
			expect(
				result.receipts.map(({ migration, mode }) => [migration, mode]),
			).toEqual([
				["0001_transactional", "transactional"],
				["0002_owns_transaction", "transaction-owning"],
				["0003_concurrent", "stepwise"],
			]);
			expect(result.receipts[2]!.steps).toMatchObject([
				{ kind: "transactional", outcome: "applied" },
				{ kind: "transactional", outcome: "applied" },
				{ kind: "create-index-concurrently", outcome: "created" },
				{ kind: "create-index-concurrently", outcome: "created" },
				{ kind: "drop-index-concurrently", outcome: "dropped" },
			]);
			return readBack(engine);
		});
		expect(clean.ledger).toEqual(
			MANIFEST.map(({ name, sql }) => ({ name, sha256: migrationSha256(sql) })),
		);
		expect(clean.notes).toHaveLength(4);
		expect(clean.auditLog).toEqual([
			{ note: "from block;" },
			{ note: "stepwise;" },
		]);
		// Between chunks, after index creation, before each ledger row and receipt.
		expect(points.length).toBeGreaterThanOrEqual(12);
		expect(
			points.filter(({ stage }) => stage === "before-index-receipt"),
		).toHaveLength(2);

		for (const [index, at] of points.entries()) {
			await withPg(async (engine) => {
				const query = pgliteQuery(engine);
				let seen = 0;
				await expect(
					applyMigrations(
						query,
						options(() => {
							if (seen++ === index) throw new Error("injected");
						}),
					),
				).rejects.toThrow("injected");
				const ledgered = (
					await engine.query<{ name: string }>(
						`SELECT name FROM core_copy_migrations ORDER BY name`,
					)
				).rows.map(({ name }) => name);
				// The interrupted migration's ledger row never commits without it.
				if (at.stage !== "before-receipt")
					expect(ledgered.every((name) => name < at.migration)).toBe(true);
				expect(
					(await engine.query(`SELECT 1 FROM core_copy_schema_locks`)).rows,
				).toEqual([]);

				const resumed = await applyMigrations(query, options());
				expect(resumed.alreadyApplied).toBe(ledgered.length);
				expect(await readBack(engine), JSON.stringify(at)).toEqual(clean);
			});
		}
	}, 60_000);

	test("changed history refuses before DDL while unhashed rows stay reported as unverified", async () => {
		await withPg(async (engine) => {
			const query = pgliteQuery(engine);
			await applyMigrations(query, options(undefined, MANIFEST.slice(0, 1)));
			// A row written by the runner before digests were recorded.
			await engine.exec(`INSERT INTO core_copy_migrations (name)
				VALUES ('0000_before_digests')`);
			const history = [{ name: "0000_before_digests", sql: "SELECT 1" }];
			const result = await applyMigrations(
				query,
				options(undefined, [...history, ...MANIFEST.slice(0, 2)]),
			);
			expect(result.history).toEqual({
				verified: 1,
				unverifiedHistorical: ["0000_before_digests"],
			});

			const edited = MANIFEST.map((m) =>
				m.name === "0001_transactional"
					? { ...m, sql: `${m.sql};\nALTER TABLE notes ADD COLUMN extra text` }
					: m,
			);
			await expect(
				applyMigrations(query, options(undefined, edited)),
			).rejects.toMatchObject({
				status: 409,
				message: expect.stringContaining(
					"Applied migration history changed: 0001_transactional",
				),
			});
			expect(
				await engine.query(`SELECT to_regclass('items') AS t`),
			).toMatchObject({ rows: [{ t: null }] });
		});
	});

	test("refuses shapes it cannot apply safely before taking the lock", async () => {
		const refused = [
			`CREATE TABLE t (id int);\nCREATE INDEX CONCURRENTLY idx_t ON t (id)`,
			`BEGIN;\nCREATE INDEX CONCURRENTLY idx_t ON t (id);\nCOMMIT`,
			`BEGIN;\nCREATE TABLE t (id int);\nCOMMIT;\nBEGIN;\nCREATE TABLE u (id int);\nCOMMIT`,
			`VACUUM notes`,
		];
		await withPg(async (engine) => {
			const query = pgliteQuery(engine);
			for (const sql of refused)
				await expect(
					applyMigrations(
						query,
						options(undefined, [{ name: "0009_bad", sql }]),
					),
				).rejects.toMatchObject({ status: 400 });
			expect(
				await engine.query(
					`SELECT count(*)::int AS n FROM core_copy_migrations`,
				),
			).toMatchObject({ rows: [{ n: 0 }] });
			expect(await engine.query(`SELECT to_regclass('t') AS t`)).toMatchObject({
				rows: [{ t: null }],
			});
		});
	});

	test("keeps an invalid index from an interrupted build and refuses steps recorded from other SQL", async () => {
		await withPg(async (engine) => {
			const query = pgliteQuery(engine);
			const concurrent = MANIFEST.slice(0, 3);
			await expect(
				applyMigrations(
					query,
					options((point) => {
						if (
							point.stage === "after-chunk" &&
							point.migration === "0003_concurrent" &&
							point.chunk === 1
						)
							throw new Error("stop");
					}, concurrent),
				),
			).rejects.toThrow("stop");
			await engine.exec(`CREATE INDEX idx_items_kind ON items (id)`);
			await expect(
				applyMigrations(query, options(undefined, concurrent)),
			).rejects.toMatchObject({
				status: 409,
				message: expect.stringContaining("without a matching build to resume"),
			});
			// What a CONCURRENTLY build killed midway leaves behind.
			await engine.exec(`UPDATE pg_index SET indisvalid = false
				WHERE indexrelid = 'idx_items_kind'::regclass`);
			await expect(
				applyMigrations(query, options(undefined, concurrent)),
			).rejects.toMatchObject({
				status: 409,
				message: expect.stringContaining("exists but is not valid"),
			});
			expect(
				await engine.query(
					`SELECT to_regclass('idx_items_kind') IS NOT NULL AS kept`,
				),
			).toMatchObject({ rows: [{ kept: true }] });

			const changed = concurrent.map((m) =>
				m.name === "0003_concurrent"
					? { ...m, sql: m.sql.replace("kind text", "kind varchar") }
					: m,
			);
			await expect(
				applyMigrations(query, options(undefined, changed)),
			).rejects.toMatchObject({
				status: 409,
				message: expect.stringContaining("partly applied from different SQL"),
			});
		});
	});

	test("a retry refuses a same-name index with another definition and builds the right one after it is dropped", async () => {
		await withPg(async (engine) => {
			const base = pgliteQuery(engine);
			let failBuild = true;
			const query: PgQuery = async (sql, params) => {
				if (failBuild && sql.startsWith("CREATE UNIQUE INDEX CONCURRENTLY")) {
					failBuild = false;
					throw new Error("connection lost");
				}
				return base(sql, params);
			};
			await expect(applyMigrations(query, options())).rejects.toThrow(
				"connection lost",
			);
			// Someone builds a non-unique index on another column under that name.
			await engine.exec(`CREATE INDEX idx_items_kind_id ON items (id)`);
			await expect(applyMigrations(query, options())).rejects.toMatchObject({
				status: 409,
				message: expect.stringContaining("exists with a different definition"),
			});
			const ledgered = async () =>
				(
					await engine.query<{ name: string }>(
						`SELECT name FROM core_copy_migrations ORDER BY name`,
					)
				).rows.map(({ name }) => name);
			expect(await ledgered()).toEqual([
				"0001_transactional",
				"0002_owns_transaction",
			]);

			await engine.exec(`DROP INDEX idx_items_kind_id`);
			const resumed = await applyMigrations(query, options());
			expect(resumed.applied).toEqual(["0003_concurrent"]);
			expect(await ledgered()).toHaveLength(3);
			expect(
				(
					await engine.query(
						`SELECT pg_get_indexdef('idx_items_kind_id'::regclass) AS def`,
					)
				).rows,
			).toEqual([
				{
					def: "CREATE UNIQUE INDEX idx_items_kind_id ON public.items USING btree (kind, id)",
				},
			]);
		});
	});

	test("reads concurrent indexes with comments in the head and USING in quoted names", async () => {
		const migrations: MigrationFile[] = [
			{
				name: "0001_checked",
				sql: [
					`CREATE TABLE "odd  USING t" (value text)`,
					`CREATE UNIQUE INDEX /* reviewed */ CONCURRENTLY checked_idx ON -- table\n"odd  USING t" /* keys */ (value)`,
					`CREATE INDEX CONCURRENTLY "checked USING uniq" ON "odd  USING t" USING hash (value)`,
				].join(`;${BREAK}`),
			},
		];
		await withPg(async (engine) => {
			const query = pgliteQuery(engine);
			let interrupted = 0;
			// Each build is interrupted once before its receipt, so the retry
			// must recognize the index it finds from the catalog definition.
			const interrupt = options((point) => {
				if (point.stage === "before-index-receipt" && interrupted++ < 2)
					throw new Error("injected");
			}, migrations);
			for (let run = 0; run < 2; run += 1)
				await expect(applyMigrations(query, interrupt)).rejects.toThrow(
					"injected",
				);
			const resumed = await applyMigrations(query, interrupt);
			expect(resumed.applied).toEqual(["0001_checked"]);
			expect(
				(
					await engine.query(`SELECT c.relname, pg_get_indexdef(c.oid) AS def
						FROM pg_class c WHERE c.relkind = 'i' AND c.relname LIKE 'checked%'
						ORDER BY c.relname`)
				).rows,
			).toEqual([
				{
					relname: "checked USING uniq",
					def: `CREATE INDEX "checked USING uniq" ON public."odd  USING t" USING hash (value)`,
				},
				{
					relname: "checked_idx",
					def: `CREATE UNIQUE INDEX checked_idx ON public."odd  USING t" USING btree (value)`,
				},
			]);
		});
	});
});
