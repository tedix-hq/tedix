// Derived from the MIT-licensed state API in Cloudflare Shell 0.4.3.
// Copyright (c) 2025 Cloudflare, Inc. See LICENSE in this directory.
import type {
	StateFindEntry,
	StateFindOptions,
	StateTreeNode,
	StateTreeOptions,
	StateTreeSummary,
} from "./backend";

type TreeOps = {
	lstat(path: string): Promise<{
		type: "file" | "directory" | "symlink";
		size: number;
		mtime: Date;
	} | null>;
	readdirWithFileTypes(path: string): Promise<
		Array<{
			name: string;
			type: "file" | "directory" | "symlink";
		}>
	>;
	resolvePath(base: string, path: string): Promise<string>;
};

export async function buildTree(
	root: string,
	ops: TreeOps,
	options: StateTreeOptions = {},
): Promise<StateTreeNode> {
	const seenDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
	return buildTreeNode(root, 0, seenDepth, ops);
}

export async function summarizeTree(
	root: string,
	ops: TreeOps,
	options: StateTreeOptions = {},
): Promise<StateTreeSummary> {
	const tree = await buildTree(root, ops, options);
	const summary: StateTreeSummary = {
		files: 0,
		directories: 0,
		symlinks: 0,
		totalBytes: 0,
		maxDepth: 0,
	};
	summarizeNode(tree, 0, summary);
	return summary;
}

export async function findInTree(
	root: string,
	ops: TreeOps,
	options: StateFindOptions = {},
): Promise<StateFindEntry[]> {
	const results: StateFindEntry[] = [];
	const matcher =
		options.pathPattern !== undefined ? globToRegex(options.pathPattern) : null;
	const nameMatcher =
		options.name !== undefined ? globToRegex(options.name) : null;
	const types = Array.isArray(options.type)
		? new Set(options.type)
		: options.type
			? new Set([options.type])
			: null;
	await visitFind(
		root,
		root,
		0,
		ops,
		options,
		matcher,
		nameMatcher,
		types,
		results,
	);
	return results;
}

async function buildTreeNode(
	path: string,
	depth: number,
	maxDepth: number,
	ops: TreeOps,
): Promise<StateTreeNode> {
	const stat = await ops.lstat(path);
	if (!stat) {
		throw new Error(`ENOENT: no such file or directory: ${path}`);
	}
	const node: StateTreeNode = {
		path,
		name: path === "/" ? "/" : path.slice(path.lastIndexOf("/") + 1),
		type: stat.type,
		size: stat.size,
	};
	if (stat.type === "directory" && depth < maxDepth) {
		const entries = await ops.readdirWithFileTypes(path);
		node.children = [];
		for (const entry of entries) {
			const childPath = await ops.resolvePath(path, entry.name);
			node.children.push(
				await buildTreeNode(childPath, depth + 1, maxDepth, ops),
			);
		}
	}
	return node;
}

function summarizeNode(
	node: StateTreeNode,
	depth: number,
	summary: StateTreeSummary,
): void {
	summary.maxDepth = Math.max(summary.maxDepth, depth);
	if (node.type === "file") {
		summary.files++;
		summary.totalBytes += node.size;
	} else if (node.type === "directory") {
		summary.directories++;
	} else {
		summary.symlinks++;
	}
	for (const child of node.children ?? []) {
		summarizeNode(child, depth + 1, summary);
	}
}

async function visitFind(
	path: string,
	root: string,
	depth: number,
	ops: TreeOps,
	options: StateFindOptions,
	pathMatcher: RegExp | null,
	nameMatcher: RegExp | null,
	types: Set<string> | null,
	results: StateFindEntry[],
): Promise<void> {
	const stat = await ops.lstat(path);
	if (!stat) return;
	const name = path === "/" ? "/" : path.slice(path.lastIndexOf("/") + 1);
	if (
		matchesFind(
			path,
			name,
			depth,
			stat,
			options,
			pathMatcher,
			nameMatcher,
			types,
		)
	) {
		results.push({
			path,
			name,
			type: stat.type,
			depth,
			size: stat.size,
			mtime: stat.mtime,
		});
	}
	if (stat.type === "directory") {
		const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
		if (depth >= maxDepth) return;
		const entries = await ops.readdirWithFileTypes(path);
		for (const entry of entries) {
			const child = await ops.resolvePath(path, entry.name);
			await visitFind(
				child,
				root,
				depth + 1,
				ops,
				options,
				pathMatcher,
				nameMatcher,
				types,
				results,
			);
		}
	}
}

function matchesFind(
	path: string,
	name: string,
	depth: number,
	stat: { type: string; size: number; mtime: Date },
	options: StateFindOptions,
	pathMatcher: RegExp | null,
	nameMatcher: RegExp | null,
	types: Set<string> | null,
): boolean {
	if (depth < (options.minDepth ?? 0)) return false;
	if (types && !types.has(stat.type)) return false;
	if (pathMatcher && !pathMatcher.test(path)) return false;
	if (nameMatcher && !nameMatcher.test(name)) return false;
	if (options.sizeMin !== undefined && stat.size < options.sizeMin)
		return false;
	if (options.sizeMax !== undefined && stat.size > options.sizeMax)
		return false;
	if (options.mtimeAfter && stat.mtime <= new Date(options.mtimeAfter))
		return false;
	if (options.mtimeBefore && stat.mtime >= new Date(options.mtimeBefore))
		return false;
	if (options.empty === true && !(stat.type === "directory" || stat.size === 0))
		return false;
	return true;
}

function globToRegex(pattern: string): RegExp {
	let i = 0;
	let re = "^";
	while (i < pattern.length) {
		const ch = pattern[i]!;
		if (ch === "*") {
			if (pattern[i + 1] === "*") {
				i += 2;
				if (pattern[i] === "/") {
					re += "(?:.+/)?";
					i++;
				} else {
					re += ".*";
				}
			} else {
				re += "[^/]*";
				i++;
			}
		} else if (ch === "?") {
			re += "[^/]";
			i++;
		} else {
			re += ch.replace(/[.+^$|\\()]/g, "\\$&");
			i++;
		}
	}
	re += "$";
	return new RegExp(re);
}
