// Writes the `mcp` block of every contract route to a plain data module.
// Workers that only need route metadata import that module, so they do not
// build every contract schema at startup.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { listContractMcpRoutes } from "../src/utils/contract-routers";

const target = fileURLToPath(
	new URL("../src/generated/contract-mcp-routes.ts", import.meta.url),
);
const routes = Object.fromEntries(listContractMcpRoutes());
writeFileSync(
	target,
	[
		"// AUTO-GENERATED — do not edit manually.",
		"// Regenerate: bun run --cwd packages/api-contract generate:mcp-routes",
		'import type { McpRouteMeta } from "../utils/mcp-route-meta";',
		"",
		`const ROUTES: Record<string, McpRouteMeta> = ${JSON.stringify(routes)};`,
		"",
		"/** The `mcp` block of every contract route that declares one, by endpoint path. */",
		"export const CONTRACT_MCP_ROUTES: ReadonlyMap<string, McpRouteMeta> =",
		"\tnew Map(Object.entries(ROUTES));",
		"",
	].join("\n"),
);
const formatted = Bun.spawnSync(["vp", "fmt", target], {
	stdio: ["inherit", "inherit", "inherit"],
});
if (formatted.exitCode !== 0) process.exit(formatted.exitCode);
