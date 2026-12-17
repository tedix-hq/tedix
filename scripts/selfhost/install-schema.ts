/**
 * Self-host schema install and upgrade for the core Postgres store.
 *
 *   bun scripts/selfhost/install-schema.ts install --database-url <url> [--at <commit>] [--seed] [--allow-deferred a,b]
 *   bun scripts/selfhost/install-schema.ts check   --database-url <url> [--at <commit>]
 *
 * `install` applies packages/db/drizzle-pg through the Postgres migration
 * runner (scripts/db/pg-migrations/runner.ts), the code behind Ship's schema
 * step, so the ledger (`core_copy_migrations`, with each file's SHA-256), the
 * rollout lock, the deferred-migration rule and the history check are the
 * production ones. Each migration commits with its ledger row, so an
 * interrupted install resumes by running `install` again.
 * `check` runs the API's own gate (`postgresSchemaIssue`, apps/api/src/core-schema.ts)
 * and exits 3 when the API would answer 503 `schema_behind`.
 * `--at <commit>` uses that commit's migration list and required-migration
 * list instead of this checkout's, to rehearse an upgrade from an older main.
 * `--seed` adds one fictional organization (idempotent).
 * Production holds "deferred" migrations (index builds, drops) back from
 * populated databases. A first install into an empty database applies them;
 * an upgrade applies them only when named in `--allow-deferred a,b`.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { hyperdriveQuery } from "../../apps/core-copy/src/hyperdrive-query.ts";
import { DEFERRED_BUNDLED_MIGRATIONS } from "../../apps/core-copy/src/schema-rollout.ts";
import { applyMigrations } from "../db/pg-migrations/runner.ts";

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

async function install(
	url: string,
	at: string | undefined,
	seed: boolean,
	allow: string[] | undefined,
) {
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
		const allowDeferred = allow ?? (fresh ? deferred : []);
		const result = await applyMigrations(query, {
			migrations: CORE_COPY_MIGRATIONS,
			deferred: DEFERRED_BUNDLED_MIGRATIONS,
			...(allowDeferred.length ? { allowDeferred } : {}),
		});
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
const url = arg("database-url") ?? process.env.CORE_DATABASE_URL;
if (!url || (command !== "install" && command !== "check")) {
	console.error(
		"usage: install-schema.ts install|check --database-url <url> [--at <commit>] [--seed]",
	);
	process.exit(2);
}
const at = arg("at");
if (command === "install")
	await install(
		url,
		at,
		process.argv.includes("--seed"),
		arg("allow-deferred")?.split(",").filter(Boolean),
	);
else process.exitCode = await check(url, at);
process.exit(process.exitCode ?? 0);
