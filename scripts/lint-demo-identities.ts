#!/usr/bin/env bun
/**
 * Reject known private identities in sample text without publishing the names.
 *
 * The scan covers ~400 MB (mostly immutable migration snapshots) and took about
 * a minute of every local push. clean-file-cache.ts remembers the files already
 * found clean by this script and denylist, so only new or changed files are
 * read. Within a scan, repeated normalized blocks and their incoming token
 * context share verdicts across snapshots.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openCleanFiles } from "./clean-file-cache.ts";
import denylist from "./demo-identity-hashes.json";

type IdentityHash = { words: number; sha256: string };

const sha256 = (data: string | Uint8Array) =>
	Bun.CryptoHasher.hash("sha256", data, "hex");

function scanDemoIdentities(root: string, paths: string[]): string[] {
	const clean = openCleanFiles({
		root,
		name: "demo-identities",
		scanner: import.meta.url,
	});
	const scan = createDemoIdentityScanner();
	const findings = paths.filter(isDemoIdentityPath).flatMap((path) => {
		if (clean.has(path)) return [];
		let bytes: Buffer;
		try {
			bytes = readFileSync(join(root, path));
		} catch {
			return [];
		}
		const found = bytes.includes(0) ? [] : scan(path, bytes.toString("utf8"));
		if (!found.length) clean.add(path, bytes);
		return found;
	});
	clean.save();
	return findings;
}

export function isDemoIdentityPath(path: string): boolean {
	return (
		path === "AGENT-REVIEW.md" ||
		path.startsWith("docs/public/") ||
		/(?:^|[/._-])(?:demo|sample|fixtures?|snapshots?|__fixtures__|__snapshots__|__tests__|tests?|browser-tests|examples?)(?:[/._-]|$)/i.test(
			path,
		)
	);
}

export function demoIdentityFindings(
	path: string,
	source: string,
	hashes: readonly IdentityHash[] = denylist,
): string[] {
	return createDemoIdentityScanner(hashes)(path, source);
}

/** Reuse phrase verdicts across snapshots, including when the content cache is cold. */
export function createDemoIdentityScanner(
	hashes: readonly IdentityHash[] = denylist,
	digest: (phrase: string) => string = sha256,
): (path: string, source: string) => string[] {
	const byLength = new Map<number, Set<string>>();
	for (const { words, sha256 } of hashes) {
		if (!byLength.has(words)) byLength.set(words, new Set());
		byLength.get(words)!.add(sha256);
	}
	const carryLength = Math.max(1, ...byLength.keys()) - 1;
	// Long windows are mostly unique; hashing costs less than caching their strings.
	const phraseCaches = new Map(
		[...byLength.keys()]
			.filter((length) => length <= 2)
			.map((length) => [length, new Map<string, boolean>()]),
	);
	const blocks = new Map<
		string,
		{
			tail: string[];
			tailKey: string;
			tailLines: number[];
			findings: number[];
		}
	>();
	let blockChars = 0;
	return (path, source) => {
		const decoded = source.replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) =>
			String.fromCharCode(parseInt(hex, 16)),
		);

		const lines = new Set<number>();
		let prefix: string[] = [];
		let prefixKey = "";
		let carryLines: number[] = [];
		let firstLine = 0;
		let blockStart = 0;
		let lineStart = 0;
		for (let line = 0; lineStart <= decoded.length; line++) {
			const newline = decoded.indexOf("\n", lineStart);
			const end = newline < 0 ? decoded.length : newline;
			const length = end - lineStart;
			lineStart = newline < 0 ? decoded.length + 1 : newline + 1;
			// Content-defined boundaries survive inserted lines in successive snapshots.
			// Every line is included; the boundary only chooses a memoization unit.
			if (length % 32 !== 0 && newline >= 0) continue;
			const blockSource = decoded.slice(blockStart, end);
			const key = prefixKey + "\0" + blockSource;
			let block = blocks.get(key);
			if (!block) {
				const tokens = [...prefix];
				// Negative offsets refer to incoming tokens; nonnegative offsets are block lines.
				const tokenLines = prefix.map((_, index) => -index - 1);
				// Newlines are normalization and case-context boundaries.
				const sourceLines = blockSource
					.normalize("NFKC")
					.toLowerCase()
					.split("\n");
				for (let row = 0; row < sourceLines.length; row++) {
					for (const match of sourceLines[row]!.matchAll(/[\p{L}\p{N}]+/gu)) {
						tokens.push(match[0]);
						tokenLines.push(row);
					}
				}
				const findings = new Set<number>();
				for (let end = prefix.length; end < tokens.length; end++) {
					for (const [length, digests] of byLength) {
						const start = end - length + 1;
						if (start < 0) continue;
						const phrase =
							length === 1
								? tokens[end]!
								: length === 2
									? tokens[start]! + " " + tokens[end]!
									: tokens.slice(start, end + 1).join(" ");
						const verdicts = phraseCaches.get(length);
						let found = verdicts?.get(phrase);
						if (found === undefined) {
							found = digests.has(digest(phrase));
							if (verdicts) {
								if (verdicts.size >= 100_000) verdicts.clear();
								verdicts.set(phrase, found);
							}
						}
						if (found) findings.add(tokenLines[start]!);
					}
				}
				const tail = carryLength === 0 ? [] : tokens.slice(-carryLength);
				block = {
					tail,
					tailKey: tail.join(" "),
					tailLines: carryLength === 0 ? [] : tokenLines.slice(-carryLength),
					findings: [...findings],
				};
				// Eviction only repeats work; arbitrary inputs cannot grow the cache forever.
				if (key.length <= 32_000_000) {
					while (blockChars + key.length > 32_000_000) {
						const oldest = blocks.keys().next().value!;
						blocks.delete(oldest);
						blockChars -= oldest.length;
					}
					blocks.set(key, block);
					blockChars += key.length;
				}
			} else {
				blocks.delete(key);
				blocks.set(key, block);
			}
			const absoluteLine = (offset: number) =>
				offset < 0 ? carryLines[-offset - 1]! : firstLine + offset + 1;
			for (const offset of block.findings) lines.add(absoluteLine(offset));
			carryLines = block.tailLines.map(absoluteLine);
			prefix = block.tail;
			prefixKey = block.tailKey;
			firstLine = line + 1;
			blockStart = lineStart;
		}

		return [...lines]
			.sort((a, b) => a - b)
			.map((line) => `${path}:${line}: use a fictional sample identity`);
	};
}

if (import.meta.main) {
	const root = fileURLToPath(new URL("..", import.meta.url));
	const paths = execFileSync(
		"git",
		["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
		{ cwd: root, encoding: "utf8" },
	)
		.split("\0")
		.filter(Boolean);
	const findings = scanDemoIdentities(root, paths);
	for (const finding of findings) console.error(finding);
	console.log(`Demo identities: ${findings.length} findings`);
	if (findings.length) process.exitCode = 1;
}
