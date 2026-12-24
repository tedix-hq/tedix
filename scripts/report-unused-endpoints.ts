#!/usr/bin/env bun

/**
 * Report-only (never a gate, always exits 0): lists public API contract keys
 * with no caller in Tedix OS, the CLI or the desktop app. Procedures whose
 * `mcp.audience` is `platform` or `service` are skipped because machines call them. A caller is a dotted
 * chain such as `orpc.workItems.list` the string "workItems.list" or the path "workItems/list"; line
 * breaks and `?.` between the segments are allowed. Output is a lead for a
 * human check: dynamic or generated callers can still hide a use.
 *
 * Usage: `bun scripts/report-unused-endpoints.ts [--json]`
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const CALLER_ROOTS = ["apps/os/src", "packages/cli/src", "apps/desktop"];
const SOURCE_FILE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", ".git"]);

export interface ContractKey {
	/** Dotted key under the API contract, e.g. `adapterBindings.listByAdapter`. */
	key: string;
	/** True when `mcp.audience` is `platform` or `service`. */
	internal: boolean;
}

type Procedure = {
	"~orpc": { meta?: { "~openapi"?: { mcp?: { audience?: string } } } };
};

function isProcedure(node: unknown): node is Procedure {
	if (typeof node !== "object" || node === null) return false;
	const inner = (node as Record<string, unknown>)["~orpc"];
	return typeof inner === "object" && inner !== null && "errorMap" in inner;
}

/** Flatten a contract router into dotted keys with their audience. */
export function collectKeys(
	router: unknown,
	prefix: string[] = [],
): ContractKey[] {
	if (isProcedure(router)) {
		return [
			{
				key: prefix.join("."),
				internal:
					(router["~orpc"].meta?.["~openapi"]?.mcp?.audience ?? "tenant") !==
					"tenant",
			},
		];
	}
	if (typeof router !== "object" || router === null) return [];
	return Object.entries(router).flatMap(([name, child]) =>
		collectKeys(child, [...prefix, name]),
	);
}

/** Keys that are public: tenant audience. */
export function publicKeys(keys: readonly ContractKey[]): string[] {
	return keys.filter((k) => !k.internal).map((k) => k.key);
}

/** Keys with no dotted-chain or dotted-string match in `source`. */
export function findUncalled(
	keys: readonly string[],
	source: string,
): string[] {
	return keys.filter((key) => {
		const segments = key
			.split(".")
			.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
		const chain = new RegExp(
			`(?:^|[^\\w$])${segments.join("(?:\\s*(?:\\?\\.|\\.)\\s*|/)")}(?![\\w$])`,
		);
		return !chain.test(source);
	});
}

function sourceFiles(directory: string): string[] {
	let entries: string[];
	try {
		entries = readdirSync(directory);
	} catch {
		return [];
	}
	return entries.flatMap((entry) => {
		if (SKIPPED_DIRS.has(entry)) return [];
		const path = join(directory, entry);
		if (statSync(path).isDirectory()) return sourceFiles(path);
		return SOURCE_FILE.test(path) && !/\.(?:test|spec)\./.test(path)
			? [path]
			: [];
	});
}

if (import.meta.main) {
	const { apiContract } = await import("@tedix/api-contract/contracts/api");
	const keys = publicKeys(collectKeys(apiContract));
	const source = CALLER_ROOTS.flatMap((root) =>
		sourceFiles(join(REPO_ROOT, root)),
	)
		.map((file) => readFileSync(file, "utf8"))
		.join("\n");
	const uncalled = findUncalled(keys, source).sort();
	if (process.argv.includes("--json")) {
		console.log(JSON.stringify({ checked: keys.length, uncalled }, null, 2));
	} else {
		console.log(uncalled.join("\n"));
		console.error(
			`\n${uncalled.length} of ${keys.length} public contract keys have no caller in OS, CLI or desktop (report only).`,
		);
	}
}
