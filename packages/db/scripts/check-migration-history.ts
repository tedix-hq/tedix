import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	exitForDrizzleKitError,
	requireOk,
	runDrizzleKit,
	type DrizzleKitResponse,
} from "./drizzle-kit-command";

export function assertMigrationHistoryConsistent(
	response: DrizzleKitResponse,
): void {
	requireOk(response, "Drizzle migration history check");
}

const LOGS_MIGRATIONS = fileURLToPath(
	new URL("../logs-db/migrations/", import.meta.url),
);

/**
 * Ship refuses a release whose logs migrations share a number; catch it here.
 * On 8 Dec 2026 two 0028 files landed minutes apart and held every deploy.
 */
export function assertLogsMigrationNumbersUnique(files: string[]): void {
	const seen = new Map<string, string>();
	for (const file of files.filter((name) => name.endsWith(".sql")).sort()) {
		const number = /^(\d+)_/.exec(file)?.[1];
		if (!number) throw new Error(`logs migration ${file} has no number prefix`);
		const previous = seen.get(number);
		if (previous)
			throw new Error(
				`logs migrations ${previous} and ${file} share number ${number}; renumber the one that is not applied`,
			);
		seen.set(number, file);
	}
}

export function checkMigrationHistory(): void {
	const response = runDrizzleKit(["check"]);
	assertMigrationHistoryConsistent(response);
	assertLogsMigrationNumbersUnique(readdirSync(LOGS_MIGRATIONS));
	console.log("Drizzle migration history is consistent");
}

if (import.meta.main) {
	try {
		checkMigrationHistory();
	} catch (error) {
		exitForDrizzleKitError(error);
	}
}
