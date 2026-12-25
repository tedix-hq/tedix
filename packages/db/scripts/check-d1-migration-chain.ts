import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	compareMigrationLedger,
	readMigrationManifest,
} from "./check-live-migration-ledger";
import { discoverDrizzleMigrations } from "./migration-integrity";
import { runWrangler } from "./wrangler-command";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { getPlatformProxy } from "wrangler";
import { createDbQueryClient } from "../src/query-client";
import { readD1MigrationInspection } from "../src/queries/migration-inspection";

function successfulResults(
	payload: unknown[],
	index: number,
	context: string,
): unknown[] {
	const result = payload[index];
	if (
		!isRecord(result) ||
		result.success !== true ||
		!Array.isArray(result.results)
	) {
		throw new Error(`${context} did not succeed`);
	}
	return result.results;
}

export function assertLocalMigrationInspection(
	payload: unknown,
	expectedNames: string[],
): void {
	if (!Array.isArray(payload) || payload.length !== 2) {
		throw new Error(
			"Local D1 migration inspection returned an unexpected envelope",
		);
	}
	const names = successfulResults(
		payload,
		0,
		"Local migration ledger query",
	).map((row, index) => {
		if (!isRecord(row) || typeof row.name !== "string") {
			throw new Error(`Local migration ledger row ${index} is invalid`);
		}
		return row.name;
	});
	compareMigrationLedger(expectedNames, names, false);

	const foreignKeys = successfulResults(payload, 1, "PRAGMA foreign_key_check");
	if (foreignKeys.length > 0) {
		throw new Error(
			`PRAGMA foreign_key_check found ${foreignKeys.length} violation(s)`,
		);
	}
}

const D1_BINDING = "DB";

/**
 * The chain only ever runs against a throwaway local store, so its Wrangler
 * config is written next to that store and names no real database.
 */
const LOCAL_CHAIN_CONFIG = JSON.stringify({
	name: "local-d1-migration-chain",
	d1_databases: [
		{
			binding: D1_BINDING,
			database_name: "local-d1-migration-chain",
			database_id: "00000000-0000-0000-0000-000000000000",
			migrations_dir: "drizzle",
			migrations_pattern: "drizzle/*/migration.sql",
			migrations_table: "tedix_drizzle_migrations",
		},
	],
});

const DB_ROOT = fileURLToPath(new URL("../", import.meta.url));

function snapshotDigest(directory: string): string {
	const hash = createHash("sha256");
	function visit(relative: string): void {
		for (const entry of readdirSync(path.join(directory, relative), {
			withFileTypes: true,
		}).sort((a, b) => a.name.localeCompare(b.name))) {
			const name = path.join(relative, entry.name);
			if (entry.isDirectory()) visit(name);
			else {
				if (!entry.isFile())
					throw new Error(`Unexpected snapshot entry: ${name}`);
				hash.update(
					JSON.stringify([
						name,
						createHash("sha256")
							.update(readFileSync(path.join(directory, name)))
							.digest("hex"),
					]),
				);
			}
		}
	}
	visit("");
	return hash.digest("hex");
}

export async function checkD1MigrationChain(
	options: {
		dbRoot?: string;
		cacheDirectory?: string;
		env?: NodeJS.ProcessEnv;
		inspect?: typeof readD1MigrationInspection;
	} = {},
): Promise<{ cachedCount: number; appliedCount: number }> {
	const started = performance.now();
	const phase = (name: string, since: number) =>
		console.log(
			`[D1 chain ${new Date().toISOString()}] ${name}: ${(performance.now() - since).toFixed(0)}ms`,
		);
	const dbRoot = options.dbRoot ?? DB_ROOT;
	const env = options.env ?? process.env;
	// CI rehearses from empty unless the run configures a snapshot cache with
	// TEDIX_D1_CHAIN_CACHE_DIR: the certified lanes persist verified prefixes
	// between runs, and the digest-verified restore plus the same ledger and
	// foreign-key inspection keep every failure signal. TEDIX_D1_CHAIN_FULL_REPLAY=1
	// always forces the clean run, as does any cache miss or damaged snapshot.
	const envCacheDirectory = env.TEDIX_D1_CHAIN_CACHE_DIR?.trim() || undefined;
	const configuredCache = envCacheDirectory !== undefined;
	const fullReplay =
		env.TEDIX_D1_CHAIN_FULL_REPLAY === "1" ||
		((env.CI === "true" || env.CI === "1") && !configuredCache);
	const manifest = readMigrationManifest(
		path.join(dbRoot, "migration-integrity.json"),
	);
	const expectedNames = manifest.migrations.map(({ name }) => name);
	// Discover files even on a complete hit, so unrecorded migrations cannot hide.
	const migrations = discoverDrizzleMigrations(path.join(dbRoot, "drizzle"));
	compareMigrationLedger(
		expectedNames,
		migrations.map(({ name }) => name),
		false,
	);
	// Hash actual SQL digests, not the possibly stale integrity manifest.
	const hash = createHash("sha256")
		.update(readFileSync(fileURLToPath(import.meta.url)))
		.update(readFileSync(new URL("./wrangler-command.ts", import.meta.url)))
		.update(readFileSync(path.join(DB_ROOT, "../../bun.lock")))
		.update(JSON.stringify([process.version, process.platform, process.arch]));
	const keys = migrations.map((migration) => {
		hash.update(JSON.stringify(migration));
		return hash.copy().digest("hex");
	});
	const cacheDirectory =
		options.cacheDirectory ??
		envCacheDirectory ??
		path.join(tmpdir(), "tedix-d1-chain-cache-v1");
	const persistencePath = mkdtempSync(path.join(tmpdir(), "tedix-d1-chain-"));
	// Keep Wrangler's debug log out of both the snapshot tree and ~/.wrangler/logs
	// so every invocation skips scanning and pruning the shared global log dir.
	const wranglerLogPath = `${persistencePath}.wrangler.log`;
	const configRoot = `${persistencePath}.config`;
	const configPath = path.join(configRoot, "wrangler.jsonc");
	const previousRegistryPath = process.env.WRANGLER_REGISTRY_PATH;
	let cachedCount = 0;
	try {
		mkdirSync(configRoot);
		writeFileSync(configPath, LOCAL_CHAIN_CONFIG);
		symlinkSync(
			path.resolve(dbRoot, "drizzle"),
			path.join(configRoot, "drizzle"),
			"dir",
		);
		const restoreStarted = performance.now();
		if (!fullReplay) {
			for (let count = keys.length; count > 0; count--) {
				const snapshot = path.join(cacheDirectory, keys[count - 1]!);
				if (!existsSync(path.join(snapshot, "digest"))) continue;
				// A damaged snapshot is a miss, never evidence of a checked prefix.
				if (
					snapshotDigest(path.join(snapshot, "state")) !==
					readFileSync(path.join(snapshot, "digest"), "utf8")
				)
					continue;
				cpSync(path.join(snapshot, "state"), persistencePath, {
					recursive: true,
				});
				cachedCount = count;
				break;
			}
		}
		phase(
			`snapshot restore (${cachedCount}/${keys.length}; ${fullReplay ? "full replay" : "cache enabled"})`,
			restoreStarted,
		);
		const common = [
			D1_BINDING,
			"--local",
			"--persist-to",
			persistencePath,
			"--config",
			configPath,
		];
		const applyStarted = performance.now();
		if (cachedCount < expectedNames.length) {
			runWrangler(["d1", "migrations", "apply", ...common], {
				cwd: dbRoot,
				// Suppress Wrangler's progress-table redraws, update-check banner race,
				// metrics, and global ~/.wrangler/logs cleanup scans.
				env: {
					CI: "1",
					WRANGLER_LOG: "error",
					WRANGLER_LOG_PATH: wranglerLogPath,
					WRANGLER_HIDE_BANNER: "true",
					WRANGLER_SEND_METRICS: "false",
				},
			});
		}
		phase(
			`Wrangler migrations apply (${expectedNames.length - cachedCount} pending)`,
			applyStarted,
		);
		const inspectStarted = performance.now();
		// Keep the dev-registry write inside the throwaway tree, like the
		// Wrangler log above, so the shared global registry stays untouched.
		process.env.WRANGLER_REGISTRY_PATH = `${persistencePath}.registry`;
		// Read the same workerd store without booting a second Wrangler CLI.
		const proxy = await getPlatformProxy<{ DB: D1Database }>({
			configPath,
			persist: { path: path.join(persistencePath, "v3") },
			remoteBindings: false,
			envFiles: [],
		});
		try {
			assertLocalMigrationInspection(
				await (options.inspect ?? readD1MigrationInspection)(
					createDbQueryClient(proxy.env.DB),
				),
				expectedNames,
			);
		} finally {
			await proxy.dispose();
		}
		phase("Local D1 ledger and foreign-key inspection", inspectStarted);
		if (!fullReplay && cachedCount < keys.length) {
			const publishStarted = performance.now();
			mkdirSync(cacheDirectory, { recursive: true });
			const staging = mkdtempSync(path.join(cacheDirectory, ".snapshot-"));
			try {
				cpSync(persistencePath, path.join(staging, "state"), {
					recursive: true,
				});
				writeFileSync(
					path.join(staging, "digest"),
					snapshotDigest(path.join(staging, "state")),
				);
				const destination = path.join(cacheDirectory, keys.at(-1)!);
				// Another checker may already have published the same immutable snapshot.
				try {
					renameSync(staging, destination);
				} catch (error) {
					if (!existsSync(destination)) throw error;
				}
			} finally {
				rmSync(staging, { recursive: true, force: true });
			}
			phase("snapshot publish", publishStarted);
		}
		console.log(
			`D1 migration chain passed (${expectedNames.length} applied; ${cachedCount} restored; foreign keys valid)`,
		);
		phase("total", started);
		return { cachedCount, appliedCount: expectedNames.length - cachedCount };
	} finally {
		if (previousRegistryPath === undefined) {
			delete process.env.WRANGLER_REGISTRY_PATH;
		} else {
			process.env.WRANGLER_REGISTRY_PATH = previousRegistryPath;
		}
		rmSync(persistencePath, { recursive: true, force: true });
		rmSync(`${persistencePath}.registry`, { recursive: true, force: true });
		rmSync(configRoot, { recursive: true, force: true });
		rmSync(wranglerLogPath, { force: true });
	}
}

if (import.meta.main) await checkD1MigrationChain();
