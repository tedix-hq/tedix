import { appendFileSync } from "node:fs";
import {
	parseMigrationIntegrityManifest,
	type MigrationIntegrityManifest,
} from "./migration-integrity";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseWranglerJson, type runWrangler } from "./wrangler-command";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	remoteD1CfQuerySync,
	remoteDatabaseId,
} from "../../../scripts/lib/remote-d1";

// Resolve the installation's database through its explicit Wrangler binding.
export const D1_DATABASE_NAME = "DB";
export const D1_MIGRATIONS_TABLE = "tedix_drizzle_migrations";

const DB_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const MANIFEST_PATH = path.join(DB_ROOT, "migration-integrity.json");
const D1_CPU_RESET_CODE = /\bcode"?\s*:\s*7429\b/i;
// Read-only callers only: a write must never be replayed after a lost response.
const TRANSIENT_NETWORK_ERROR =
	/\bfetch failed\b|\bsocket hang up\b|\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_[A-Z_]+)\b/;
const D1_LEDGER_READ_ATTEMPTS = 4;

function waitSynchronously(delayMs: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
}

export function withD1LedgerReadRetry<T>(
	operation: () => T,
	options: {
		attempts?: number;
		wait?: (delayMs: number) => void;
	} = {},
): T {
	const attempts = options.attempts ?? D1_LEDGER_READ_ATTEMPTS;
	const wait = options.wait ?? waitSynchronously;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			return operation();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const reason = D1_CPU_RESET_CODE.test(message)
				? "D1 reset migration ledger read with code 7429"
				: TRANSIENT_NETWORK_ERROR.test(message)
					? "D1 migration ledger read hit a transient network error"
					: undefined;
			if (!reason || attempt === attempts) {
				throw error;
			}
			const delayMs = 1_000 * 2 ** (attempt - 1);
			console.warn(
				`${reason}; retrying in ${delayMs}ms (attempt ${attempt + 1}/${attempts})`,
			);
			wait(delayMs);
		}
	}
	throw new Error("D1 migration ledger retry loop exited unexpectedly");
}

export function parseAppliedMigrationNames(payload: unknown): string[] {
	if (!Array.isArray(payload) || payload.length !== 1) {
		throw new Error(
			"D1 migration ledger query returned an unexpected envelope",
		);
	}
	const result = payload[0];
	if (
		!isRecord(result) ||
		result.success !== true ||
		!Array.isArray(result.results)
	) {
		throw new Error("D1 migration ledger query did not succeed");
	}
	return result.results.map((row, index) => {
		if (!isRecord(row) || typeof row.name !== "string") {
			throw new Error(`D1 migration ledger row ${index} has no string name`);
		}
		return row.name;
	});
}

export function compareMigrationLedger(
	expected: string[],
	applied: string[],
	allowPending: boolean,
): { appliedCount: number; pending: string[] } {
	for (const [index, name] of applied.entries()) {
		if (expected[index] !== name) {
			throw new Error(
				`Live D1 migration ledger diverged at position ${index}: expected ${expected[index] ?? "<none>"}, found ${name}`,
			);
		}
	}
	const pending = expected.slice(applied.length);
	if (!allowPending && pending.length > 0) {
		throw new Error(
			`Live D1 has ${pending.length} pending migration(s): ${pending.join(", ")}`,
		);
	}
	return { appliedCount: applied.length, pending };
}

export function readMigrationManifest(
	manifestPath = MANIFEST_PATH,
): MigrationIntegrityManifest {
	return parseMigrationIntegrityManifest(readFileSync(manifestPath, "utf8"));
}

export function readInstallationD1(sql: string): unknown {
	const databaseId = remoteDatabaseId(
		path.join(DB_ROOT, "wrangler.jsonc"),
		D1_DATABASE_NAME,
	);
	return remoteD1CfQuerySync({
		databaseId,
		sql,
	});
}

export function checkLiveMigrationLedger(options: {
	allowPending: boolean;
	run?: typeof runWrangler;
	manifest?: MigrationIntegrityManifest;
}): { appliedCount: number; pending: string[] } {
	const manifest = options.manifest ?? readMigrationManifest();
	const sql = `SELECT name FROM ${D1_MIGRATIONS_TABLE} ORDER BY id`;
	const command = options.run;
	const payload = withD1LedgerReadRetry(() => {
		if (!command) return readInstallationD1(sql);
		// remote-d1: runWrangler audits this argv before executing it.
		return parseWranglerJson(
			command([
				"d1",
				"execute",
				D1_DATABASE_NAME,
				"--remote",
				"--config",
				"wrangler.jsonc",
				"--command",
				sql,
				"--json",
			]),
			"D1 migration ledger query",
		);
	});
	const applied = parseAppliedMigrationNames(payload);
	return compareMigrationLedger(
		manifest.migrations.map(({ name }) => name),
		applied,
		options.allowPending,
	);
}

if (import.meta.main) {
	const allowPending = process.argv.includes("--allow-pending");
	const result = checkLiveMigrationLedger({ allowPending });
	const output = process.env.GITHUB_OUTPUT;
	if (output)
		appendFileSync(output, `pending-count=${result.pending.length}\n`);
	console.log(
		`Live D1 migration ledger is ${result.pending.length === 0 ? "current" : "a valid prefix"} (${result.appliedCount} applied, ${result.pending.length} pending)`,
	);
}
