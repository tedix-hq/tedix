// Run from the repository root with bun scripts/report-agent-access.ts.
// Source inventory, not an authorization check. A projected route need not
// be available to a chat. A hidden route may have a separate chat binding.
import { apiContract } from "@tedix/api-contract/contracts/api";
import { collectKeys } from "./report-unused-endpoints";
import { bindingIndex } from "../apps/workspace-do/src/env-declarations";
import { CURATED_MCP_TOOL_NAMES } from "../packages/api-contract/src/generated/curated-mcp-tool-names";
import type { McpRouteMeta } from "../packages/api-contract/src/utils/mcp-route-meta";

const keys = new Set(collectKeys(apiContract).map((row) => row.key));
const callers = new Map<string, Set<string>>();
const pageTools = new Set<string>();
for (const root of ["apps/os/src", "apps/desktop"])
	for (const file of new Bun.Glob(
		root + "/**/*.{ts,tsx,js,jsx,mjs,cjs}",
	).scanSync(".")) {
		if (
			/\.(test|spec)\.|\/(node_modules|dist|build|fixtures|__tests__|demo|generated)\//.test(
				file,
			)
		)
			continue;
		const source = await Bun.file(file).text();
		if (file.includes("webmcp")) pageTools.add(file);
		for (const [chain] of source.matchAll(/\b\w+(?:\s*\??\.\s*\w+)+/g)) {
			const parts = chain.split(/\s*\??\.\s*/);
			for (let start = 0; start < parts.length - 1; start++) {
				for (let end = start + 2; end <= parts.length; end++) {
					const key = parts.slice(start, end).join(".");
					if (!keys.has(key)) continue;
					const files = callers.get(key) ?? new Set<string>();
					files.add(file);
					callers.set(key, files);
				}
			}
		}
	}
const procedures = [...callers.keys()].sort().map((key) => {
	const procedure = key
		.split(".")
		.reduce<unknown>(
			(node, name) => (node as Record<string, unknown>)[name],
			apiContract,
		) as {
		"~orpc": {
			meta?: {
				"~openapi"?: { summary?: string; method?: string; mcp?: McpRouteMeta };
			};
		};
	};
	const route = procedure["~orpc"].meta?.["~openapi"];
	const m = route?.mcp;
	return {
		key,
		summary: route?.summary,
		method: route?.method,
		projection: m?.hidden ? "hidden" : (m?.audience ?? "tenant"),
		toolOverride: m?.tool,
		scope: m?.scope ?? m?.endpointScope,
		files: [...(callers.get(key) ?? [])].sort(),
	};
});
console.log(
	JSON.stringify(
		{
			procedures,
			workspaceChat: bindingIndex.split("\n"),
			curatedTools: CURATED_MCP_TOOL_NAMES,
			pageToolFiles: [...pageTools].sort(),
		},
		null,
		2,
	),
);
