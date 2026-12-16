/**
 * Persistent REPL input history — Claude-Code-style ↑/↓ recall that survives
 * restarts. One JSON-encoded string per line in `~/.tedix/history` (or
 * `$TEDIX_CONFIG_DIR/history`), so multi-line composed inputs round-trip.
 * Fail-soft everywhere: a missing/corrupt file yields an empty history and a
 * failed append is ignored — history must never break the REPL.
 */

import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { withFileLockSync } from "./local-file-lock";

export const HISTORY_LIMIT = 1_000;
// Even one-byte legacy entries need a newline between entries.
const HISTORY_TRIM_CHECK_BYTES = 2 * HISTORY_LIMIT - 1;

export function replHistoryPath(): string {
	const dir = process.env.TEDIX_CONFIG_DIR ?? join(homedir(), ".tedix");
	return join(dir, "history");
}

function parseHistory(raw: string): string[] {
	const entries: string[] = [];
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as unknown;
			if (typeof parsed === "string" && parsed.length > 0) {
				entries.push(parsed);
			}
		} catch {
			// Tolerate a hand-edited plain-text line.
			entries.push(line);
		}
	}
	return entries;
}

/** Load persisted history, oldest first, capped at {@link HISTORY_LIMIT}. */
export function loadReplHistory(): string[] {
	try {
		return parseHistory(readFileSync(replHistoryPath(), "utf8")).slice(
			-HISTORY_LIMIT,
		);
	} catch {
		return [];
	}
}

export interface HistoryMatch {
	index: number;
	value: string;
}

/**
 * Find the previous case-insensitive history entry containing `query`.
 *
 * `beforeIndex` is exclusive, so feeding the returned index back into the
 * next call implements repeated Ctrl-R without wrapping around. An empty
 * query deliberately matches every entry and recalls the newest command.
 */
export function findPreviousHistoryMatch(
	history: string[],
	query: string,
	beforeIndex = history.length,
): HistoryMatch | null {
	const needle = query.toLocaleLowerCase();
	const start = Math.min(Math.max(0, beforeIndex), history.length) - 1;
	for (let index = start; index >= 0; index--) {
		const value = history[index];
		if (value?.toLocaleLowerCase().includes(needle)) {
			return { index, value };
		}
	}
	return null;
}

function trimAndAppend(path: string, entries: string[], line: string): void {
	const temporary = `${path}.${randomUUID()}.tmp`;
	const retained = entries
		.slice(1 - HISTORY_LIMIT)
		.map((entry) => `${JSON.stringify(entry)}\n`)
		.join("");
	try {
		writeFileSync(temporary, retained + line, { flag: "wx", mode: 0o600 });
		renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
}

/** Append one submitted input to the history file. Never throws. */
export function appendReplHistory(entry: string): void {
	if (!entry.trim()) return;
	try {
		const path = replHistoryPath();
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		// An append to the old inode would be lost if it raced the rename.
		withFileLockSync(
			`${path}.lock`,
			() => {
				const fd = openSync(
					path,
					constants.O_RDWR |
						constants.O_CREAT |
						constants.O_APPEND |
						constants.O_NOFOLLOW |
						constants.O_NONBLOCK,
					0o600,
				);
				try {
					const stat = fstatSync(fd);
					if (!stat.isFile()) return;
					if ((stat.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);

					const line = `${JSON.stringify(entry)}\n`;
					if (stat.size >= HISTORY_TRIM_CHECK_BYTES) {
						const entries = parseHistory(readFileSync(fd, "utf8"));
						if (entries.length >= HISTORY_LIMIT) {
							trimAndAppend(path, entries, line);
							return;
						}
					}

					// Keep a hand-edited final line separate even if it lacks a newline.
					const last = Buffer.alloc(1);
					const needsNewline =
						stat.size > 0 &&
						readSync(fd, last, 0, 1, stat.size - 1) === 1 &&
						last[0] !== 0x0a;
					appendFileSync(fd, needsNewline ? `\n${line}` : line);
				} finally {
					closeSync(fd);
				}
			},
			"REPL history",
		);
	} catch {
		// fail-soft — history persistence is best-effort
	}
}
