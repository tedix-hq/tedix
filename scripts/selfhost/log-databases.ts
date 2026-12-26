/**
 * Creates, upgrades and checks the tables of the self-host log databases
 * (`LOGS_DB` and the numbered ones) from packages/db/logs-db/migrations.
 *
 * workerd does the work: the generated installation directory holds
 * `log-schema.capnp`, one Worker on the D1 service and storage the API uses.
 * Each migration commits together with its row in `tedix_logs_migrations`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	LOG_SCHEMA_CONFIG,
	LOG_SCHEMA_MIGRATIONS,
} from "../../packages/installation-manifest/src/selfhost-capnp.ts";
import { assertPinnedWorkerd } from "../../packages/installation-manifest/src/selfhost-runtime.ts";
import { migrationSha256 } from "../db/pg-migrations/statements.ts";

const MIGRATIONS = "packages/db/logs-db/migrations";

export interface LogDatabaseTarget {
	/** The pinned workerd binary. */
	runtime: string;
	/** What `selfhost:config` generated, on the machine that runs workerd. */
	installDir: string;
}

interface LogDatabaseState {
	database: string;
	recorded?: number;
	applied?: number;
	pending?: number;
	next?: string;
	error?: string;
}

/** Refuse a target that cannot work, before anything is changed. */
export function assertLogDatabaseTarget({
	runtime,
	installDir,
}: LogDatabaseTarget) {
	assertPinnedWorkerd(runtime);
	if (!existsSync(join(installDir, LOG_SCHEMA_CONFIG)))
		throw new Error(
			`${installDir} has no ${LOG_SCHEMA_CONFIG}: generate the installation with selfhost:config first, or pass --install-dir`,
		);
}

function migrations(at: string | undefined) {
	const git = (...args: string[]) =>
		execFileSync("git", args, { encoding: "utf8" });
	const names = at
		? git("ls-tree", "--name-only", `${at}:${MIGRATIONS}`).split("\n")
		: readdirSync(MIGRATIONS);
	return names
		.filter((name) => name.endsWith(".sql"))
		.sort()
		.map((name) => {
			const sql = at
				? git("show", `${at}:${MIGRATIONS}/${name}`)
				: readFileSync(join(MIGRATIONS, name), "utf8");
			return { name, sql, sha256: migrationSha256(sql) };
		});
}

/** Prints one line per log database and returns the state of each. */
export function runLogDatabases(
	mode: "install" | "check",
	{ runtime, installDir }: LogDatabaseTarget,
	at: string | undefined,
): LogDatabaseState[] {
	const list = migrations(at);
	writeFileSync(join(installDir, LOG_SCHEMA_MIGRATIONS), JSON.stringify(list));
	const result = spawnSync(
		runtime,
		["test", "--experimental", join(installDir, LOG_SCHEMA_CONFIG)],
		{ encoding: "utf8", env: { ...process.env, MODE: mode } },
	);
	const lines = `${result.stdout}`
		.split("\n")
		.filter((line) => line.startsWith('{"event":"log_database"'));
	if (result.status !== 0 || !lines.length)
		throw new Error(
			`workerd could not open the log databases\n${result.error?.message ?? `${result.stdout}${result.stderr}`}`,
		);
	return lines.map((line) => {
		const state = JSON.parse(line) as LogDatabaseState;
		console.log(
			JSON.stringify({ ...state, at: at ?? "checkout", total: list.length }),
		);
		return state;
	});
}
