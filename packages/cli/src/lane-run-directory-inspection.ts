import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Receipt } from "./lane-receipts";

export function runReferences(retained: Receipt[]) {
	return {
		referenced: retained.flatMap((row) =>
			row.repo ? [resolve(row.repo)] : [],
		),
		receipted: new Set(retained.map((row) => `${row.itemId}-${row.version}`)),
	};
}

/** Sorted names of immediate subdirectories, or empty if the directory cannot be read. */
export function runDirectories(runs: string): string[] {
	try {
		return readdirSync(runs, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
}
