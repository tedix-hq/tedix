import { expect, it } from "vite-plus/test";
import {
	listContractMcpRoutes,
	listSignedInOnlyRoutes,
} from "../utils/contract-routers";
import {
	CONTRACT_MCP_ROUTES,
	SIGNED_IN_ONLY_ROUTES,
} from "./contract-mcp-routes";

// MCP scope checks read the generated copy; a stale one changes access.
it("matches the mcp blocks on the contract routes", () => {
	expect(
		[...CONTRACT_MCP_ROUTES],
		"Run bun run --cwd packages/api-contract generate:mcp-routes",
	).toEqual([...listContractMcpRoutes()]);
});

// The gateway refuses an approval card that no replay could run from this copy.
it("matches the signed-in-only tags on the contract routes", () => {
	expect(
		[...SIGNED_IN_ONLY_ROUTES],
		"Run bun run --cwd packages/api-contract generate:mcp-routes",
	).toEqual([...listSignedInOnlyRoutes()]);
});
