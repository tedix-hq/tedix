import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	runLocalPostgresSql,
	startLocalPostgres,
} from "@tedix/db/test/local-postgres";
import { applyLocalMigrations } from "./local-migrations";
import { startNativePostgres, stopNativePostgres } from "./native-postgres";

/** Set by `bun run-local`; the local Workers read the core store from it. */
export const LOCAL_CORE_DATABASE_URL_ENV = "TEDIX_LOCAL_CORE_DATABASE_URL";
/** Where the D1 commands that build seed rows keep their database. */
export const LOCAL_SEED_PERSIST_ENV = "TEDIX_LOCAL_SEED_PERSIST_TO";
/** A PostgreSQL 17 installation to run instead of Docker; the Mac app bundles one. */
const LOCAL_POSTGRES_DIR_ENV = "TEDIX_LOCAL_POSTGRES_DIR";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const REPO_ROOT = resolve(import.meta.dirname, "../..");
const DATABASE = "tedix";
// The local Workers open their own connections for every request.
const SETTINGS = ["max_connections=500"];

export interface LocalCorePostgres {
	url: string;
	/** What runs it, for the person at the terminal. */
	description: string;
	/** Fast shutdown. `remove` also deletes the data. */
	stop(options?: { remove?: boolean }): void;
}

/** The loopback Postgres URL local Workers use, or null outside `bun run-local`. */
export function localCoreDatabaseUrl(
	env: NodeJS.ProcessEnv = process.env,
): string | null {
	const value = env[LOCAL_CORE_DATABASE_URL_ENV]?.trim();
	if (!value) return null;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error(`${LOCAL_CORE_DATABASE_URL_ENV} is not a URL`);
	}
	if (
		(url.protocol !== "postgres:" && url.protocol !== "postgresql:") ||
		!LOOPBACK_HOSTS.has(url.hostname)
	)
		throw new Error(
			`${LOCAL_CORE_DATABASE_URL_ENV} must be a postgres:// URL on this computer (127.0.0.1, localhost or [::1])`,
		);
	return value;
}

/** One Postgres container and data volume per local state directory. */
export function localCorePostgresName(statePath: string): string {
	const digest = createHash("sha256")
		.update(resolve(statePath))
		.digest("hex")
		.slice(0, 16);
	return `tedix-local-core-${digest}`;
}

const nativeInstallation = () => process.env[LOCAL_POSTGRES_DIR_ENV]?.trim();
const nativeData = (statePath: string) => join(resolve(statePath), "postgres");

/** Starts, or restarts, the state directory's Postgres server. */
export async function startLocalCorePostgres(
	statePath: string,
): Promise<LocalCorePostgres> {
	const installation = nativeInstallation();
	if (installation) {
		const data = nativeData(statePath);
		const server = await startNativePostgres({
			installation: resolve(installation),
			data,
			database: DATABASE,
			settings: SETTINGS,
		});
		return {
			url: server.url,
			description: `Postgres in ${data}`,
			stop: ({ remove = false } = {}) => {
				server.stop();
				if (remove) rmSync(data, { recursive: true, force: true });
			},
		};
	}
	const name = localCorePostgresName(statePath);
	const server = await startLocalPostgres({
		container: name,
		volume: name,
		database: DATABASE,
		settings: SETTINGS,
	});
	return { ...server, description: `Postgres container ${name}` };
}

/** The URL can hold a password, and other accounts can read command lines. */
function coreCopy(
	script: string,
	args: string[],
	url: string,
	label: string,
): void {
	const result = spawnSync("bun", [script, ...args], {
		cwd: join(REPO_ROOT, "apps/core-copy"),
		encoding: "utf8",
		timeout: 600_000,
		env: { ...process.env, [LOCAL_CORE_DATABASE_URL_ENV]: url },
	});
	if (result.status !== 0)
		throw new Error(
			`${label} failed: ${(result.stderr || result.stdout || String(result.error)).trim()}`,
		);
}

/** The D1 database file below a persistence directory. */
function localD1File(persistPath: string): string | null {
	const directory = join(persistPath, "v3/d1/miniflare-D1DatabaseObject");
	if (!existsSync(directory)) return null;
	const files = readdirSync(directory).filter(
		(name) => name.endsWith(".sqlite") && name !== "metadata.sqlite",
	);
	if (files.length > 1)
		throw new Error(`More than one local D1 database in ${directory}`);
	return files[0] ? join(directory, files[0]) : null;
}

/**
 * The last D1 migration a release that kept the core store on D1 could have
 * applied. carry-local-d1-forward.ts names the matching Postgres migration.
 */
export const LAST_CORE_D1_MIGRATION =
	"20261223224059_provider_execution_member/migration.sql";
/** Set on the database until every row has arrived; such a copy starts over. */
const CARRYING = "tedix: carrying local D1 data forward";

/**
 * Installs the core schema. Before Postgres, local mode kept the core store in
 * D1 inside the state directory; the first start on Postgres copies those rows
 * once. The D1 files are only read: a copy of them is brought up to date and
 * read from, and it is deleted afterwards.
 */
export async function prepareLocalCoreStore(options: {
	statePath: string;
	url: string;
	environment: Record<string, string>;
}): Promise<void> {
	const { statePath, url } = options;
	const [state] = await runLocalPostgresSql(
		url,
		`SELECT current_database() AS name,
			to_regclass('public.core_copy_migrations') IS NOT NULL AS installed,
			(SELECT shobj_description(oid, 'pg_database') FROM pg_database
				WHERE datname = current_database()) AS note`,
	);
	const interrupted = state?.note === CARRYING;
	const previous =
		interrupted || !state?.installed ? localD1File(statePath) : null;
	if (!previous) {
		if (interrupted)
			throw new Error(
				`Could not carry your local data forward: its D1 database is no longer in ${statePath}`,
			);
		coreCopy(
			"scripts/apply-local-schema.ts",
			[],
			url,
			"Installing the core schema",
		);
		return;
	}
	console.log("→ Carrying your existing local data into Postgres");
	const scratch = join(statePath, "carry-forward");
	rmSync(scratch, { recursive: true, force: true });
	try {
		cpSync(join(statePath, "v3/d1"), join(scratch, "v3/d1"), {
			recursive: true,
		});
		await applyLocalMigrations({
			dbRoot: join(REPO_ROOT, "packages/db"),
			environment: {
				...options.environment,
				[LOCAL_SEED_PERSIST_ENV]: scratch,
			},
			through: LAST_CORE_D1_MIGRATION,
		});
		if (interrupted) {
			const schemas = await runLocalPostgresSql(
				url,
				"SELECT quote_ident(nspname) AS name FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'",
			);
			await runLocalPostgresSql(
				url,
				`${schemas.map(({ name }) => `DROP SCHEMA ${name} CASCADE;`).join("\n")}
				CREATE SCHEMA public;`,
			);
		}
		const note = (text: string) =>
			runLocalPostgresSql(
				url,
				`COMMENT ON DATABASE "${state!.name}" IS ${text}`,
			);
		await note(`'${CARRYING}'`);
		coreCopy(
			"scripts/carry-local-d1-forward.ts",
			[localD1File(scratch)!],
			url,
			"Copying the rows",
		);
		await note("NULL");
	} catch (error) {
		throw new Error(
			`Could not carry your local data forward. Nothing in ${join(statePath, "v3/d1")} was changed, and the next start tries again. ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	console.log("→ Your existing local data is in Postgres");
}

/** Copies seeded D1 rows into Postgres; rows Postgres already holds are kept. */
export function copyLocalSeedsToPostgres(seedPath: string, url: string): void {
	const file = localD1File(seedPath);
	if (!file) return;
	coreCopy(
		"scripts/copy-local-d1.ts",
		[file],
		url,
		"Copying local seed data to Postgres",
	);
}

/** Removes a state directory's Postgres server and its data. */
export function removeLocalCorePostgres(statePath: string): void {
	const installation = nativeInstallation();
	if (installation) {
		const data = nativeData(statePath);
		stopNativePostgres({ installation: resolve(installation), data });
		rmSync(data, { recursive: true, force: true });
		return;
	}
	const name = localCorePostgresName(statePath);
	spawnSync("docker", ["rm", "-f", "--volumes", name], { stdio: "ignore" });
	spawnSync("docker", ["volume", "rm", "-f", name], { stdio: "ignore" });
}
