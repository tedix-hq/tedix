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
const UNIQUE_INDEX_DEF = `CREATE UNIQUE INDEX "idx USING kind_id" ON public."items  USING kind" USING btree (kind, id)`;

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
			`CREATE TABLE "items  USING kind" (id integer PRIMARY KEY, kind text)`,
			`INSERT INTO notes VALUES ('stepwise')`,
			`CREATE INDEX CONCURRENTLY "idx_items_kind" ON "items  USING kind" USING hash ("kind")`,
			`CREATE UNIQUE INDEX /* reviewed */ CONCURRENTLY "idx USING kind_id" ON -- table\n"items  USING kind" /* keys */ (kind, id)`,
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

type RunOptions = Pick<ApplyMigrationsOptions, "migrations" | "fault">;

async function withPg<T>(
	run: (
		engine: PGlite,
		apply: (
			options?: Partial<RunOptions>,
		) => ReturnType<typeof applyMigrations>,
	) => Promise<T>,
): Promise<T> {
	const engine = new PGlite();
	const query = pgliteQuery(engine);
	try {
		return await run(engine, (options) =>
			applyMigrations(query, {
				migrations: MANIFEST,
				deferred: {},
				...options,
			}),
		);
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

async function ledgerNames(engine: PGlite) {
	const { rows } = await engine.query<{ name: string }>(
		`SELECT name FROM core_copy_migrations ORDER BY name`,
	);
	return rows.map(({ name }) => name);
}

describe("Postgres migration runner", () => {
	test("an interruption at any point resumes to the same schema without replaying committed work", async () => {
		const points: FaultPoint[] = [];
		const names = MANIFEST.map(({ name }) => name);
		const clean = await withPg(async (engine, apply) => {
			const { applied } = await apply({
				fault(point) {
					points.push(point);
				},
			});
			expect(applied).toEqual(names);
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
		expect(clean.indexes).toContainEqual({
			relname: "idx USING kind_id",
			def: UNIQUE_INDEX_DEF,
			indisvalid: true,
			indisready: true,
		});
		expect(clean.indexes).not.toContainEqual(
			expect.objectContaining({ relname: "idx_items_kind" }),
		);
		// Both index builds must be exercised with a catalog entry but no receipt.
		expect(
			points.filter(({ stage }) => stage === "before-index-receipt"),
		).toHaveLength(2);

		for (const [index, at] of points.entries()) {
			await withPg(async (engine, apply) => {
				let seen = 0;
				await expect(
					apply({
						fault() {
							if (seen++ === index) throw new Error("injected");
						},
					}),
				).rejects.toThrow("injected");
				// Only completed migrations may appear in the ledger after an interruption.
				expect(await ledgerNames(engine)).toEqual(
					at.stage === "before-receipt"
						? names
						: names.slice(0, names.indexOf(at.migration)),
				);
				expect(
					(await engine.query(`SELECT 1 FROM core_copy_schema_locks`)).rows,
				).toEqual([]);

				await apply();
				expect(await readBack(engine), JSON.stringify(at)).toEqual(clean);
			});
		}
	}, 60_000);

	test("changed history refuses before DDL while unhashed rows stay reported as unverified", async () => {
		await withPg(async (engine, apply) => {
			await apply({ migrations: MANIFEST.slice(0, 1) });
			// A row written by the runner before digests were recorded.
			await engine.exec(`INSERT INTO core_copy_migrations (name)
				VALUES ('0000_before_digests')`);
			const history = [{ name: "0000_before_digests", sql: "SELECT 1" }];
			const result = await apply({
				migrations: [...history, ...MANIFEST.slice(0, 2)],
			});
			expect(result.history).toEqual({
				verified: 1,
				unverifiedHistorical: ["0000_before_digests"],
			});

			const edited = MANIFEST.map((m) =>
				m.name === "0001_transactional"
					? { ...m, sql: `${m.sql};\nALTER TABLE notes ADD COLUMN extra text` }
					: m,
			);
			await expect(apply({ migrations: edited })).rejects.toMatchObject({
				status: 409,
				message: expect.stringContaining(
					"Applied migration history changed: 0001_transactional",
				),
			});
			expect(
				await engine.query(`SELECT to_regclass('"items  USING kind"') AS t`),
			).toMatchObject({ rows: [{ t: null }] });
		});
	});

	test("refuses unsafe migration shapes without applying or ledgering them", async () => {
		const refused = [
			`CREATE TABLE t (id int);\nCREATE INDEX CONCURRENTLY idx_t ON t (id)`,
			`BEGIN;\nCREATE INDEX CONCURRENTLY idx_t ON t (id);\nCOMMIT`,
			`BEGIN;\nCREATE TABLE t (id int);\nCOMMIT;\nBEGIN;\nCREATE TABLE u (id int);\nCOMMIT`,
			`VACUUM notes`,
		];
		await withPg(async (engine, apply) => {
			for (const sql of refused)
				await expect(
					apply({ migrations: [{ name: "0009_bad", sql }] }),
				).rejects.toMatchObject({ status: 400 });
			expect(await ledgerNames(engine)).toEqual([]);
			expect(await engine.query(`SELECT to_regclass('t') AS t`)).toMatchObject({
				rows: [{ t: null }],
			});
		});
	});

	test("only resumes a concurrent build with matching SQL and a valid, matching index", async () => {
		await withPg(async (engine, apply) => {
			await expect(
				apply({
					fault(point) {
						if (
							point.stage === "after-chunk" &&
							point.migration === "0003_concurrent" &&
							point.chunk === 1
						)
							throw new Error("stop");
					},
				}),
			).rejects.toThrow("stop");
			await engine.exec(
				`CREATE INDEX idx_items_kind ON "items  USING kind" USING hash (kind)`,
			);
			await expect(apply()).rejects.toMatchObject({
				status: 409,
				message: expect.stringContaining("without a matching build to resume"),
			});
			await engine.exec(`DROP INDEX idx_items_kind`);
			await expect(
				apply({
					fault(point) {
						if (point.stage === "before-index-receipt" && point.chunk === 3)
							throw new Error("stop");
					},
				}),
			).rejects.toThrow("stop");

			const changed = MANIFEST.map((m) =>
				m.name === "0003_concurrent"
					? { ...m, sql: m.sql.replace("kind text", "kind varchar") }
					: m,
			);
			await expect(apply({ migrations: changed })).rejects.toMatchObject({
				status: 409,
				message: expect.stringContaining("partly applied from different SQL"),
			});

			// An interrupted CONCURRENTLY build can leave an invalid index behind.
			await engine.exec(`UPDATE pg_index SET indisvalid = false
				WHERE indexrelid = '"idx USING kind_id"'::regclass`);
			await expect(apply()).rejects.toMatchObject({
				status: 409,
				message: expect.stringContaining("exists but is not valid"),
			});
			// DROP succeeding also proves the runner left the invalid index in place.
			await engine.exec(`DROP INDEX "idx USING kind_id";
				CREATE INDEX "idx USING kind_id" ON "items  USING kind" (id)`);
			await expect(apply()).rejects.toMatchObject({
				status: 409,
				message: expect.stringContaining("exists with a different definition"),
			});
			expect(await ledgerNames(engine)).toEqual([
				"0001_transactional",
				"0002_owns_transaction",
			]);

			await engine.exec(`DROP INDEX "idx USING kind_id"`);
			await apply();
			expect(await ledgerNames(engine)).toEqual(
				MANIFEST.map(({ name }) => name),
			);
			expect(
				await engine.query(
					`SELECT pg_get_indexdef('"idx USING kind_id"'::regclass) AS def`,
				),
			).toMatchObject({ rows: [{ def: UNIQUE_INDEX_DEF }] });
		});
	});
});
