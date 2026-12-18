import { expect, it } from "vite-plus/test";
import { listContractMcpRoutes } from "../utils/contract-routers";
import { CONTRACT_MCP_ROUTES } from "./contract-mcp-routes";

// MCP scope checks read the generated copy; a stale one changes access.
it("matches the mcp blocks on the contract routes", () => {
	expect(
		[...CONTRACT_MCP_ROUTES],
		"Run bun run --cwd packages/api-contract generate:mcp-routes",
	).toEqual([...listContractMcpRoutes()]);
});
