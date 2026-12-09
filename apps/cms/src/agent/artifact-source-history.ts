import type { ArtifactsBinding } from "../types";
import { isPathEditable } from "./constraints";
import { themeArtifactRepoName } from "./theme-artifact-repo";
import {
	readThemeArtifactBlob,
	readThemeArtifactTree,
	readThemeArtifactTreeEntries,
} from "./theme-artifacts";

const COMMIT = /^[a-f0-9]{40}$/;
const MAX_LOG = 100;
const MAX_CHANGED_FILES = 200;
const MAX_PATCH_FILE_BYTES = 256_000;
const MAX_PATCH_TOTAL_CHARS = 400_000;
const CONTEXT_LINES = 3;
const MAX_LCS_CELLS = 4_000_000;

export interface ThemeArtifactLogEntry {
	sourceCommit: string;
	message: string;
	author: string;
	authoredAt: string;
	parents: string[];
}

export type ThemeArtifactDiffStatus = "added" | "modified" | "deleted";

export interface ThemeArtifactDiffFile {
	path: string;
	status: ThemeArtifactDiffStatus;
	/** Unified diff; absent when the file is binary, too large or over budget. */
	patch?: string;
	patchOmitted?: "binary" | "too_large" | "budget" | "not_readable";
}

function failure(what: string, error: unknown): Error {
	const code =
		error && typeof error === "object" && "code" in error ? error.code : null;
	return new Error(
		`Unable to read the Artifacts theme ${what}${typeof code === "string" ? ` (${code})` : ""}`,
	);
}

/** List commits along the first-parent chain, newest first, without a sandbox. */
export async function readThemeArtifactLog(input: {
	orgSlug: string;
	artifacts: ArtifactsBinding;
	limit?: number;
	offset?: number;
	ref?: string;
}): Promise<{ ref: string; commits: ThemeArtifactLogEntry[] }> {
	const ref = input.ref ?? "main";
	if (ref !== "main" && !COMMIT.test(ref))
		throw new Error("Log ref must be main or a full commit ID");
	const limit = Math.min(Math.max(input.limit ?? 20, 1), MAX_LOG);
	try {
		using repo = await input.artifacts.get(
			themeArtifactRepoName(input.orgSlug),
		);
		const commits = await repo.log({
			ref,
			limit,
			offset: Math.max(input.offset ?? 0, 0),
		});
		return {
			ref,
			commits: commits.map((commit) => ({
				sourceCommit: commit.hash,
				message: commit.message,
				author: commit.author.name,
				authoredAt: new Date(commit.authoredAt * 1000).toISOString(),
				parents: commit.parents,
			})),
		};
	} catch (error) {
		throw failure("history", error);
	}
}

type FlatTree = Map<string, string>;

function readable(path: string, templateSlug: string): boolean {
	if (path === "package.json" || path === "bun.lock") return true;
	return (
		/^src\/[A-Za-z0-9_./\[\]-]+$/.test(path) &&
		!path.split("/").some((part) => !part || part === "." || part === "..") &&
		isPathEditable(path, templateSlug)
	);
}

/** Collect blob hashes by path, skipping subtrees that are identical on both sides. */
async function collectChanges(
	repo: ArtifactsRepo,
	fromTree: string | null,
	toTree: string | null,
	prefix: string,
	from: FlatTree,
	to: FlatTree,
	depth = 0,
): Promise<void> {
	if (depth > 32) throw new Error("Artifacts tree too deep");
	if (fromTree === toTree) return;
	const left = fromTree
		? await readThemeArtifactTreeEntries(repo, fromTree)
		: [];
	const right = toTree ? await readThemeArtifactTreeEntries(repo, toTree) : [];
	const names = new Set([
		...left.map((e) => e.name),
		...right.map((e) => e.name),
	]);
	for (const name of [...names].sort()) {
		const a = left.find((e) => e.name === name);
		const b = right.find((e) => e.name === name);
		const path = prefix ? `${prefix}/${name}` : name;
		const aTree = a?.type === "tree" ? a.hash : null;
		const bTree = b?.type === "tree" ? b.hash : null;
		if (aTree || bTree) {
			await collectChanges(repo, aTree, bTree, path, from, to, depth + 1);
		}
		const aFile = a && a.type !== "tree" ? a : undefined;
		const bFile = b && b.type !== "tree" ? b : undefined;
		if (aFile?.hash === bFile?.hash && aFile?.mode === bFile?.mode) continue;
		if (aFile) from.set(path, aFile.hash);
		if (bFile) to.set(path, bFile.hash);
	}
}

function splitLines(text: string): string[] {
	if (!text) return [];
	const lines = text.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	return lines;
}

type Op = { kind: " " | "-" | "+"; line: string };

function diffOps(a: string[], b: string[]): Op[] {
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let endA = a.length;
	let endB = b.length;
	while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
		endA--;
		endB--;
	}
	const midA = a.slice(start, endA);
	const midB = b.slice(start, endB);
	const ops: Op[] = a.slice(0, start).map((line) => ({ kind: " ", line }));
	if ((midA.length + 1) * (midB.length + 1) > MAX_LCS_CELLS) {
		for (const line of midA) ops.push({ kind: "-", line });
		for (const line of midB) ops.push({ kind: "+", line });
	} else {
		const width = midB.length + 1;
		const table = new Uint32Array((midA.length + 1) * width);
		for (let i = midA.length - 1; i >= 0; i--)
			for (let j = midB.length - 1; j >= 0; j--)
				table[i * width + j] =
					midA[i] === midB[j]
						? table[(i + 1) * width + j + 1]! + 1
						: Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
		let i = 0;
		let j = 0;
		while (i < midA.length && j < midB.length) {
			if (midA[i] === midB[j]) {
				ops.push({ kind: " ", line: midA[i]! });
				i++;
				j++;
			} else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) {
				ops.push({ kind: "-", line: midA[i++]! });
			} else {
				ops.push({ kind: "+", line: midB[j++]! });
			}
		}
		while (i < midA.length) ops.push({ kind: "-", line: midA[i++]! });
		while (j < midB.length) ops.push({ kind: "+", line: midB[j++]! });
	}
	for (const line of a.slice(endA)) ops.push({ kind: " ", line });
	return ops;
}

/** Unified diff of two texts with three lines of context. */
export function unifiedDiff(
	path: string,
	before: string | null,
	after: string | null,
): string {
	const ops = diffOps(splitLines(before ?? ""), splitLines(after ?? ""));
	const changed = ops.flatMap((op, index) => (op.kind === " " ? [] : [index]));
	const out = [
		`--- ${before === null ? "/dev/null" : `a/${path}`}`,
		`+++ ${after === null ? "/dev/null" : `b/${path}`}`,
	];
	let cursor = 0;
	while (cursor < changed.length) {
		const first = changed[cursor]!;
		let last = first;
		cursor++;
		while (
			cursor < changed.length &&
			changed[cursor]! - last <= CONTEXT_LINES * 2
		) {
			last = changed[cursor]!;
			cursor++;
		}
		const start = Math.max(first - CONTEXT_LINES, 0);
		const end = Math.min(last + CONTEXT_LINES, ops.length - 1);
		let oldLine = 1;
		let newLine = 1;
		for (let k = 0; k < start; k++) {
			if (ops[k]!.kind !== "+") oldLine++;
			if (ops[k]!.kind !== "-") newLine++;
		}
		const hunk = ops.slice(start, end + 1);
		const oldCount = hunk.filter((op) => op.kind !== "+").length;
		const newCount = hunk.filter((op) => op.kind !== "-").length;
		out.push(
			`@@ -${oldCount === 0 ? oldLine - 1 : oldLine},${oldCount} +${newCount === 0 ? newLine - 1 : newLine},${newCount} @@`,
		);
		for (const op of hunk) out.push(`${op.kind}${op.line}`);
	}
	return out.join("\n");
}

/** Changed files and unified diffs between two exact theme commits, without a sandbox. */
export async function readThemeArtifactDiff(input: {
	orgSlug: string;
	templateSlug: string;
	artifacts: ArtifactsBinding;
	from: string;
	to: string;
}): Promise<{
	from: string;
	to: string;
	files: ThemeArtifactDiffFile[];
	truncated: boolean;
}> {
	if (!COMMIT.test(input.from) || !COMMIT.test(input.to))
		throw new Error("Invalid Artifacts source commit");
	try {
		using repo = await input.artifacts.get(
			themeArtifactRepoName(input.orgSlug),
		);
		const fromTree = await readThemeArtifactTree(repo, input.from);
		const toTree = await readThemeArtifactTree(repo, input.to);
		const before: FlatTree = new Map();
		const after: FlatTree = new Map();
		await collectChanges(repo, fromTree, toTree, "", before, after);
		const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
		const files: ThemeArtifactDiffFile[] = [];
		let budget = MAX_PATCH_TOTAL_CHARS;
		for (const path of paths.slice(0, MAX_CHANGED_FILES)) {
			const a = before.get(path);
			const b = after.get(path);
			const status: ThemeArtifactDiffStatus = !a
				? "added"
				: !b
					? "deleted"
					: "modified";
			if (!readable(path, input.templateSlug)) {
				files.push({ path, status, patchOmitted: "not_readable" });
				continue;
			}
			try {
				const [left, right] = await Promise.all([
					a ? readThemeArtifactBlob(repo, a, MAX_PATCH_FILE_BYTES) : null,
					b ? readThemeArtifactBlob(repo, b, MAX_PATCH_FILE_BYTES) : null,
				]);
				const patch = unifiedDiff(
					path,
					left ? left.content : null,
					right ? right.content : null,
				);
				if (patch.length > budget) {
					files.push({ path, status, patchOmitted: "budget" });
					continue;
				}
				budget -= patch.length;
				files.push({ path, status, patch });
			} catch (error) {
				files.push({
					path,
					status,
					patchOmitted: error instanceof TypeError ? "binary" : "too_large",
				});
			}
		}
		return {
			from: input.from,
			to: input.to,
			files,
			truncated: paths.length > MAX_CHANGED_FILES,
		};
	} catch (error) {
		throw failure("diff", error);
	}
}
