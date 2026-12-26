/**
 * Self-host schema install and upgrade: the core Postgres store and the log
 * databases.
 *
 *   bun scripts/selfhost/install-schema.ts install --database-url <url> --runtime <workerd> [--install-dir <dir>] [--at <commit>] [--seed] [--allow-deferred a,b]
 *   bun scripts/selfhost/install-schema.ts check   --database-url <url> --runtime <workerd> [--install-dir <dir>] [--at <commit>]
 *   bun scripts/selfhost/install-schema.ts release --database-url <url> --owner <id> --verified-quiescent
 *
 * `install` applies packages/db/drizzle-pg through the Postgres migration
 * runner (scripts/db/pg-migrations/runner.ts), the code behind Ship's schema
 * step, so the ledger (`core_copy_migrations`, with each file's SHA-256), the
 * rollout lock, the deferred-migration rule and the history check are the
 * production ones. Each migration commits with its ledger row, so after a
 * failed migration `install` continues where it stopped. An installer that was
 * killed also leaves the rollout lock behind: `install` then refuses and prints
 * the `release` command to run first.
 * `release` removes that lock through `releaseSchemaRolloutLock`, which refuses
 * while the five-minute lease runs, for another owner, or while schema changes
 * are still active. `--verified-quiescent` states that you checked the earlier
 * installer is no longer running.
 * `check` runs the API's own gate (`postgresSchemaIssue`, apps/api/src/core-schema.ts)
 * and exits 3 when the API would answer 503 `schema_behind`.
 * `install` and `check` then do the same for the log databases
 * (./log-databases.ts); `check` also exits 3 when one of them is behind.
 * `--only postgres` or `--only logs` does one half, when the two are on
 * different machines.
 * `--at <commit>` uses that commit's migration list and required-migration
 * list instead of this checkout's, to rehearse an upgrade from an older main.
 * `--seed` adds one fictional organization (idempotent).
 * Production holds "deferred" migrations (index builds, drops) back from
 * populated databases. A first install into an empty database applies them,
 * also when it is interrupted and resumed; an upgrade applies them only when
 * named in `--allow-deferred a,b`.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { hyperdriveQuery } from "../../apps/core-copy/src/hyperdrive-query.ts";
import { DEFERRED_BUNDLED_MIGRATIONS } from "../../apps/core-copy/src/schema-rollout.ts";
import type { PgQuery } from "../db/core-copy-types.ts";
import { RolloutError } from "../db/pg-migrations/errors.ts";
import {
	inspectSchemaRolloutLock,
	releaseSchemaRolloutLock,
} from "../db/pg-migrations/lock.ts";
import { applyMigrations } from "../db/pg-migrations/runner.ts";
import {
	assertLogDatabaseTarget,
	runLogDatabases,
	type LogDatabaseTarget,
} from "./log-databases.ts";

const DEFAULT_INSTALL_DIR = "packages/installation-manifest/selfhost/.out";

const SEED_ORGANIZATION = {
	id: "org_selfhost_demo",
	name: "Example Cooperative",
	slug: "example-cooperative",
};

function arg(name: string): string | undefined {
	const index = process.argv.indexOf(`--${name}`);
	return index > 0 ? process.argv[index + 1] : undefined;
}

// Load a generated manifest from this checkout, or from `--at <commit>`.
async function loadGenerated<T>(
	path: string,
	at: string | undefined,
): Promise<T> {
	if (!at)
		return (await import(pathToFileURL(join(process.cwd(), path)).href)) as T;
	const source = execFileSync("git", ["show", `${at}:${path}`], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	const file = join(
		mkdtempSync(join(tmpdir(), "selfhost-at-")),
		"generated.ts",
	);
	writeFileSync(file, source);
	return (await import(pathToFileURL(file).href)) as T;
}

// Exists only while a first install is unfinished. It holds the deferred
// migrations that install may apply, so a resume can tell itself from an
// upgrade, and a leftover row never authorizes a migration added later.
const FIRST_INSTALL_TABLE = "selfhost_first_install";

async function rememberFirstInstall(query: PgQuery, deferred: string[]) {
	await query(
		`CREATE TABLE IF NOT EXISTS ${FIRST_INSTALL_TABLE} (deferred_migration text PRIMARY KEY)`,
		[],
	);
	for (const name of deferred)
		await query(
			`INSERT INTO ${FIRST_INSTALL_TABLE} VALUES ($1) ON CONFLICT DO NOTHING`,
			[name],
		);
}

async function unfinishedFirstInstall(query: PgQuery): Promise<string[]> {
	const table = await query(`SELECT to_regclass($1) IS NOT NULL AS present`, [
		`public.${FIRST_INSTALL_TABLE}`,
	]);
	if (!table.rows[0]?.present) return [];
	const { rows } = await query(
		`SELECT deferred_migration FROM ${FIRST_INSTALL_TABLE}`,
		[],
	);
	return rows
		.map((row) => String(row.deferred_migration))
		.filter((name) => DEFERRED_BUNDLED_MIGRATIONS[name]);
}

/** Prints a refusal, with the release command when a lock causes it. */
async function reportRefusal(query: PgQuery, error: RolloutError) {
	console.error(error.message);
	const { lock } = await inspectSchemaRolloutLock(query);
	if (!lock) return;
	console.error(
		`\nIf that installer was killed, check that it is no longer running, then ` +
			`release its lock${lock.expired ? "" : ` after ${lock.expiresAt}`} and run install again:\n` +
			`  bun scripts/selfhost/install-schema.ts release --database-url <url> --owner ${lock.ownerId} --verified-quiescent`,
	);
}

async function release(url: string, ownerId: string): Promise<number> {
	const { query, end } = hyperdriveQuery(url);
	try {
		const result = await releaseSchemaRolloutLock(query, {
			ownerId,
			verifiedQuiescent: true,
		});
		console.log(JSON.stringify({ event: "schema_lock_release", ...result }));
		return 0;
	} catch (error) {
		if (!(error instanceof RolloutError)) throw error;
		console.error(error.message);
		return 1;
	} finally {
		await end();
	}
}

async function install(
	url: string,
	at: string | undefined,
	seed: boolean,
	allow: string[] | undefined,
): Promise<number> {
	const { CORE_COPY_MIGRATIONS } = await loadGenerated<{
		CORE_COPY_MIGRATIONS: { name: string; sql: string }[];
	}>("apps/core-copy/src/migrations.generated.ts", at);
	// Postgres notices (long identifier truncation) are expected noise here.
	const { query, end } = hyperdriveQuery(url, () => undefined);
	try {
		const ledger = await query(
			`SELECT to_regclass('public.core_copy_migrations') IS NOT NULL AS present`,
			[],
		);
		const fresh =
			!ledger.rows[0]?.present ||
			Number(
				(await query(`SELECT count(*)::int AS n FROM core_copy_migrations`, []))
					.rows[0]?.n,
			) === 0;
		const deferred = CORE_COPY_MIGRATIONS.map((m) => m.name).filter(
			(name) => DEFERRED_BUNDLED_MIGRATIONS[name],
		);
		let allowDeferred: string[];
		if (fresh) {
			allowDeferred = allow ?? deferred;
			await rememberFirstInstall(query, allowDeferred);
		} else {
			allowDeferred = [
				...new Set([
					...(allow ?? []),
					...(await unfinishedFirstInstall(query)),
				]),
			];
		}
		const result = await applyMigrations(query, {
			migrations: CORE_COPY_MIGRATIONS,
			deferred: DEFERRED_BUNDLED_MIGRATIONS,
			...(allowDeferred.length ? { allowDeferred } : {}),
		});
		await query(`DROP TABLE IF EXISTS ${FIRST_INSTALL_TABLE}`, []);
		const modes: Record<string, number> = {};
		for (const { mode } of result.receipts)
			modes[mode] = (modes[mode] ?? 0) + 1;
		console.log(
			JSON.stringify({
				event: "schema_installed",
				at: at ?? "checkout",
				applied: result.applied.length,
				alreadyApplied: result.alreadyApplied,
				total: result.total,
				head: CORE_COPY_MIGRATIONS.at(-1)?.name,
				modes,
				verifiedHistory: result.history.verified,
				unverifiedHistorical: result.history.unverifiedHistorical.length,
			}),
		);
		if (seed) {
			await query(
				`INSERT INTO organizations (id, name, slug, type) VALUES ($1, $2, $3, 'organization')
				 ON CONFLICT (id) DO NOTHING`,
				[SEED_ORGANIZATION.id, SEED_ORGANIZATION.name, SEED_ORGANIZATION.slug],
			);
			const rows = await query(
				`SELECT count(*)::int AS n FROM organizations`,
				[],
			);
			console.log(
				JSON.stringify({
					event: "organization_seeded",
					...SEED_ORGANIZATION,
					organizations: rows.rows[0]?.n,
				}),
			);
		}
		return 0;
	} catch (error) {
		if (!(error instanceof RolloutError)) throw error;
		await reportRefusal(query, error);
		return 1;
	} finally {
		await end();
	}
}

// Same decision the API makes before serving; one process, one isolate.
async function check(url: string, at: string | undefined): Promise<number> {
	const { REQUIRED_CORE_MIGRATIONS } = await loadGenerated<{
		REQUIRED_CORE_MIGRATIONS: readonly string[];
	}>("apps/api/src/core-schema-migrations.generated.ts", at);
	const env = { CORE_STORE: "postgres", CORE_DATABASE_URL: url };
	let issue: { error: string; migration: string } | null;
	if (!at) {
		const { postgresSchemaIssue } =
			await import("../../apps/api/src/core-schema.ts");
		issue = await postgresSchemaIssue(env as never, {
			waitUntil: () => undefined,
		});
	} else {
		// An older commit's gate is its required list against the same ledger.
		const { query, end } = hyperdriveQuery(url);
		try {
			const rows = await query(`SELECT name FROM core_copy_migrations`, []);
			const applied = new Set(rows.rows.map((row) => String(row.name)));
			const missing = REQUIRED_CORE_MIGRATIONS.findLast(
				(name) => !applied.has(name),
			);
			issue = missing ? { error: "schema_behind", migration: missing } : null;
		} finally {
			await end();
		}
	}
	console.log(
		JSON.stringify({
			event: "schema_gate",
			at: at ?? "checkout",
			required: REQUIRED_CORE_MIGRATIONS.at(-1),
			serving: !issue,
			...(issue
				? { status: 503, error: issue.error, migration: issue.migration }
				: { status: 200 }),
		}),
	);
	return issue ? 3 : 0;
}

const [command] = process.argv.slice(2);
const only = arg("only");
const url = arg("database-url") ?? process.env.CORE_DATABASE_URL;
const owner = arg("owner");
const releasing =
	command === "release" &&
	owner !== undefined &&
	process.argv.includes("--verified-quiescent");
const runtime = arg("runtime") ?? process.env.SELFHOST_WORKERD_BIN;
const logs: LogDatabaseTarget | null =
	only !== "postgres" && runtime
		? {
				runtime: resolve(runtime),
				installDir: resolve(arg("install-dir") ?? DEFAULT_INSTALL_DIR),
			}
		: null;
const migrating =
	(command === "install" || command === "check") &&
	(only === undefined || only === "postgres" || only === "logs") &&
	(only === "postgres" || logs !== null);
if (!(releasing || migrating) || (!url && (releasing || only !== "logs"))) {
	console.error(
		"usage: install-schema.ts install|check --database-url <url> --runtime <workerd> [--install-dir <dir>] [--only postgres|logs] [--at <commit>] [--seed] [--allow-deferred a,b]\n" +
			"       install-schema.ts release --database-url <url> --owner <id> --verified-quiescent",
	);
	process.exit(2);
}
const at = arg("at");

async function run(): Promise<number> {
	if (releasing) return release(url as string, owner as string);
	let code = 0;
	if (logs) assertLogDatabaseTarget(logs);
	if (only !== "logs") {
		code =
			command === "install"
				? await install(
						url as string,
						at,
						process.argv.includes("--seed"),
						arg("allow-deferred")?.split(",").filter(Boolean),
					)
				: await check(url as string, at);
		// A refused Postgres install stops before the log databases.
		if (command === "install" && code) return code;
	}
	if (logs) {
		const states = runLogDatabases(
			command === "install" ? "install" : "check",
			logs,
			at,
		);
		if (states.some((state) => state.error)) return 1;
		if (states.some((state) => state.pending)) code = 3;
	}
	return code;
}

process.exit(
	await run().catch((error) => {
		console.error(error instanceof Error ? error.message : error);
		return 1;
	}),
);
