// Derived from the MIT-licensed state API in Cloudflare Shell 0.4.3.
// Copyright (c) 2025 Cloudflare, Inc. See LICENSE in this directory.
import type {
	StateFileReplaceResult,
	StateFileSearchResult,
	StateReplaceInFilesResult,
	StateReplaceInFilesOptions,
	StateReplaceResult,
	StateSearchOptions,
	StateTextMatch,
} from "./backend";
import { StateBatchOperationError } from "./backend";
import { diffContent } from "./text-diff";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeText(value: string): Uint8Array {
	return textEncoder.encode(value);
}

export function decodeText(value: Uint8Array): string {
	return textDecoder.decode(value);
}

export function searchTextContent(
	content: string,
	query: string,
	options: StateSearchOptions = {},
): StateTextMatch[] {
	const matcher = createTextMatcher(query, options);
	const matches: StateTextMatch[] = [];
	const lines = content.split("\n");

	for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
		const lineText = lines[lineIndex]!;
		matcher.lastIndex = 0;

		for (;;) {
			const match = matcher.exec(lineText);
			if (!match) {
				break;
			}

			matches.push({
				line: lineIndex + 1,
				column: match.index + 1,
				match: match[0],
				lineText,
				...(options.contextBefore
					? {
							beforeLines: lines.slice(
								Math.max(0, lineIndex - options.contextBefore),
								lineIndex,
							),
						}
					: {}),
				...(options.contextAfter
					? {
							afterLines: lines.slice(
								lineIndex + 1,
								lineIndex + 1 + options.contextAfter,
							),
						}
					: {}),
			});

			if (
				options.maxMatches !== undefined &&
				matches.length >= options.maxMatches
			) {
				return matches;
			}

			if (match[0].length === 0) {
				matcher.lastIndex++;
			}
		}
	}

	return matches;
}

export function replaceTextContent(
	content: string,
	search: string,
	replacement: string,
	options: StateSearchOptions = {},
): StateReplaceResult {
	const matcher = createTextMatcher(search, options);
	let replaced = 0;
	const nextContent = content.replace(matcher, () => {
		replaced++;
		return replacement;
	});

	return {
		replaced,
		content: nextContent,
	};
}

export async function collectFileSearchResults(
	paths: string[],
	readFile: (path: string) => Promise<string>,
	search: (content: string) => StateTextMatch[],
): Promise<StateFileSearchResult[]> {
	const results: StateFileSearchResult[] = [];

	for (const path of paths) {
		const content = await readFile(path);
		const matches = search(content);
		if (matches.length > 0) {
			results.push({ path, matches });
		}
	}

	return results;
}

export async function collectFileReplaceResults(
	paths: string[],
	readFile: (path: string) => Promise<string>,
	writeFile: (path: string, content: string) => Promise<void>,
	deleteFile: (path: string) => Promise<void>,
	search: string,
	replacement: string,
	options: StateReplaceInFilesOptions = {},
): Promise<StateReplaceInFilesResult> {
	const files: StateFileReplaceResult[] = [];
	let totalReplacements = 0;
	const appliedSnapshots: Array<{ path: string; previous: string | null }> = [];

	try {
		for (const path of paths) {
			const current = await readFile(path);
			const replaced = replaceTextContent(
				current,
				search,
				replacement,
				options,
			);
			if (replaced.replaced === 0) {
				continue;
			}

			if (!options.dryRun) {
				await writeFile(path, replaced.content);
				appliedSnapshots.push({ path, previous: current });
			}

			files.push({
				path,
				replaced: replaced.replaced,
				content: replaced.content,
				diff: diffContent(current, replaced.content, path, path),
			});
			totalReplacements += replaced.replaced;
		}
	} catch (error) {
		const rollback = options.rollbackOnError ?? true;
		const rollbackError = rollback
			? await rollbackSnapshots(appliedSnapshots, writeFile, deleteFile)
			: undefined;
		throw new StateBatchOperationError({
			operation: "replaceInFiles",
			message: error instanceof Error ? error.message : String(error),
			rolledBack: rollback,
			rollbackError,
		});
	}

	return {
		dryRun: options.dryRun ?? false,
		files,
		totalFiles: files.length,
		totalReplacements,
	};
}

export async function rollbackSnapshots(
	snapshots: Array<{ path: string; previous: string | null }>,
	writeFile: (path: string, content: string) => Promise<void>,
	deleteFile: (path: string) => Promise<void>,
): Promise<string | undefined> {
	let rollbackError: string | undefined;
	for (let index = snapshots.length - 1; index >= 0; index--) {
		const snapshot = snapshots[index]!;
		try {
			if (snapshot.previous === null) {
				await deleteFile(snapshot.path);
			} else {
				await writeFile(snapshot.path, snapshot.previous);
			}
		} catch (error) {
			rollbackError = error instanceof Error ? error.message : String(error);
			break;
		}
	}
	return rollbackError;
}

function createTextMatcher(query: string, options: StateSearchOptions): RegExp {
	if (query.length === 0) {
		throw new Error("Search query must not be empty");
	}

	let source = options.regex ? query : escapeRegExp(query);
	if (options.wholeWord) {
		source = `\\b(?:${source})\\b`;
	}

	try {
		return new RegExp(source, options.caseSensitive === false ? "gi" : "g");
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Invalid search pattern: ${message}`);
	}
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
