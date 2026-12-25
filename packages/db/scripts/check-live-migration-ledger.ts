import {
	parseMigrationIntegrityManifest,
	type MigrationIntegrityManifest,
} from "./migration-integrity";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const DB_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const MANIFEST_PATH = path.join(DB_ROOT, "migration-integrity.json");
export function compareMigrationLedger(
	expected: string[],
	applied: string[],
	allowPending: boolean,
): { appliedCount: number; pending: string[] } {
	for (const [index, name] of applied.entries()) {
		if (expected[index] !== name) {
			throw new Error(
				`Local D1 migration ledger diverged at position ${index}: expected ${expected[index] ?? "<none>"}, found ${name}`,
			);
		}
	}
	const pending = expected.slice(applied.length);
	if (!allowPending && pending.length > 0) {
		throw new Error(
			`Local D1 has ${pending.length} pending migration(s): ${pending.join(", ")}`,
		);
	}
	return { appliedCount: applied.length, pending };
}

export function readMigrationManifest(
	manifestPath = MANIFEST_PATH,
): MigrationIntegrityManifest {
	return parseMigrationIntegrityManifest(readFileSync(manifestPath, "utf8"));
}
