import { copyFileSync, renameSync, writeFileSync } from "node:fs";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { parse, type ParseError } from "jsonc-parser";

/** Read another app's settings text, refusing a file that is not a JSON object. */
export function parseHostConfig(
	text: string,
	path: string,
): Record<string, unknown> {
	if (!text.trim()) return {};
	const errors: ParseError[] = [];
	const value = parse(text, errors, { allowTrailingComma: true });
	if (errors.length || !isRecord(value))
		throw new Error(`Expected a JSON object in ${path}; file was not changed`);
	return value;
}

/**
 * Replace another app's settings file in one step, keeping a backup of `text`,
 * its current content. Writes nothing when `next` is the same.
 */
export function writeHostConfig(
	path: string,
	next: string,
	text: string,
): { path: string; backup?: string } {
	if (next === text) return { path };
	let backup: string | undefined;
	if (text) {
		backup = `${path}.bak-tedix-${new Date().toISOString().replace(/[-:]|\.\d+/g, "")}`;
		copyFileSync(path, backup);
	}
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, next, { mode: 0o600 });
	renameSync(temporary, path);
	return { path, ...(backup ? { backup } : {}) };
}
