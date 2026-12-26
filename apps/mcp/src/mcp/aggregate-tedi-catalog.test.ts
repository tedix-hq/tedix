import { expect, it } from "vite-plus/test";
import { CURATED_MCP_TOOL_NAMES } from "@tedix/api-contract/generated/curated-mcp-tool-names";
import snapshot from "./aggregate-tedi-catalog.generated.json";
import { aggregateTediCatalog } from "./aggregate-tedi-catalog-source";
import { buildHomeSurfaceTools } from "./home-surface-tools";

it("keeps the runtime tedi catalog identical to its contract-backed source", () => {
	expect(snapshot).toEqual(JSON.parse(JSON.stringify(aggregateTediCatalog)));
});

it("includes curated Home and tedi names in the saved-reference inventory", () => {
	const curatedNames = [
		...snapshot.full.map(({ name }) => name),
		...snapshot.collaboration.map(({ name }) => name),
		...snapshot.skills.map(({ name }) => name),
		...buildHomeSurfaceTools().map(({ toolId }) =>
			toolId.replace(/^home__/, ""),
		),
	];
	expect(CURATED_MCP_TOOL_NAMES).toEqual([...new Set(curatedNames)].sort());
});
