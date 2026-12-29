import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	docker,
	LOCAL_POSTGRES_IMAGE,
	startLocalPostgres,
} from "@tedix/db/test/local-postgres";
import { run, step } from "./local-progress";
import {
	preparePostgresData,
	startNativePostgres,
	stopNativePostgres,
} from "./native-postgres";

/** Set by `bun run-local`; the local Workers read the core store from it. */
export const LOCAL_CORE_DATABASE_URL_ENV = "TEDIX_LOCAL_CORE_DATABASE_URL";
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

/**
 * Gets the database image when it is not here yet, as its own step: it can take
 * minutes on a slow connection, longer than starting a container may take.
 */
export async function downloadLocalCorePostgres(): Promise<void> {
	if (nativeInstallation()) return;
	if (docker(["image", "inspect", LOCAL_POSTGRES_IMAGE]).status === 0) return;
	await step("Downloading PostgreSQL (about 150 MB, once)", () =>
		run("docker", ["pull", "--quiet", LOCAL_POSTGRES_IMAGE]),
	);
}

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

/** Installs the core schema, or upgrades the one an earlier start installed. */
export function installLocalCoreSchema(url: string): void {
	// The URL can hold a password, and other accounts can read command lines.
	const result = spawnSync("bun", ["scripts/apply-local-schema.ts"], {
		cwd: join(REPO_ROOT, "apps/core-copy"),
		encoding: "utf8",
		timeout: 600_000,
		env: { ...process.env, [LOCAL_CORE_DATABASE_URL_ENV]: url },
	});
	if (result.status !== 0)
		throw new Error(
			`Installing the core schema failed: ${(result.stderr || result.stdout || String(result.error)).trim()}`,
		);
}

/** Packaging only: adds an empty core store for first starts to a Postgres. */
export function prepareLocalCoreData(installation: string): Promise<void> {
	return preparePostgresData(
		{ installation: resolve(installation), database: DATABASE },
		installLocalCoreSchema,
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
