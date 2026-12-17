import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	startLocalPostgres,
	type LocalPostgres,
} from "@tedix/db/test/local-postgres";

/** Set by `bun run-local`; the local Workers read the core store from it. */
export const LOCAL_CORE_DATABASE_URL_ENV = "TEDIX_LOCAL_CORE_DATABASE_URL";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const REPO_ROOT = resolve(import.meta.dirname, "../..");

/** The loopback Postgres URL local Workers use, or null for the D1 core store. */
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

/** Starts, or restarts, the state directory's Postgres server and installs the bundled core schema. */
export async function startLocalCorePostgres(
	statePath: string,
): Promise<LocalPostgres> {
	const name = localCorePostgresName(statePath);
	const server = await startLocalPostgres({
		container: name,
		volume: name,
		database: "tedix",
		// The local Workers open their own connections for every request.
		settings: ["max_connections=500"],
	});
	try {
		await applyLocalCoreSchema(server.url);
	} catch (error) {
		server.stop();
		throw error;
	}
	return server;
}

function bun(script: string, args: string[], label: string): void {
	const result = spawnSync("bun", [script, ...args], {
		cwd: join(REPO_ROOT, "apps/core-copy"),
		encoding: "utf8",
		timeout: 300_000,
	});
	if (result.status !== 0)
		throw new Error(
			`${label} failed: ${(result.stderr || result.stdout || String(result.error)).trim()}`,
		);
}

export function applyLocalCoreSchema(url: string): void {
	bun("scripts/apply-local-schema.ts", [url], "Installing the core schema");
}

/** The shared local D1 database file every local Worker opens. */
function localD1File(statePath: string): string | null {
	const directory = join(statePath, "v3/d1/miniflare-D1DatabaseObject");
	if (!existsSync(directory)) return null;
	const files = readdirSync(directory).filter(
		(name) => name.endsWith(".sqlite") && name !== "metadata.sqlite",
	);
	if (files.length > 1)
		throw new Error(`More than one local D1 database in ${directory}`);
	return files[0] ? join(directory, files[0]) : null;
}

/** Copies seeded D1 rows into Postgres; rows Postgres already holds are kept. */
export function copyLocalSeedsToPostgres(statePath: string, url: string): void {
	const file = localD1File(statePath);
	if (!file) return;
	bun(
		"scripts/copy-local-d1.ts",
		[file, url],
		"Copying local seed data to Postgres",
	);
}

/** Removes a state directory's Postgres container and its data volume. */
export function removeLocalCorePostgres(statePath: string): void {
	const name = localCorePostgresName(statePath);
	spawnSync("docker", ["rm", "-f", "--volumes", name], { stdio: "ignore" });
	spawnSync("docker", ["volume", "rm", "-f", name], { stdio: "ignore" });
}
