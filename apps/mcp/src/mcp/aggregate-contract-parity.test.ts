import { resolveContractEndpoint } from "@tedix/api-contract/utils/contract-routers";
import { describe, expect, it } from "vite-plus/test";
import { buildAggregateTediTools } from "./aggregate-tedis";
import { buildHomeSurfaceTools } from "./home-surface-tools";

function nativeRpcTools() {
	return [
		...buildHomeSurfaceTools(),
		...buildAggregateTediTools(
			[
				{
					slug: "cedar",
					tediId: "10000000-0000-4000-8000-000000000001",
					organizationId: "20000000-0000-4000-8000-000000000001",
					runtimeKind: "agent",
				},
				{
					slug: "birch",
					tediId: "10000000-0000-4000-8000-000000000002",
					organizationId: "20000000-0000-4000-8000-000000000001",
					surface: "collaboration",
				},
			],
			{ MCP_URL: "https://mcp.example.test" } as CloudflareEnv,
		),
	].filter((tool) => tool.config?.transport === "rpc");
}

// Keys the RPC handler consumes or reconciles against the contract itself.
const HANDLER_OWNED_STATIC_KEYS = new Set([
	"tediId",
	"__tedixOmitAggregateTediId",
]);

function strictObjectKeys(schema: unknown): Set<string> | null {
	const def = (schema as { _zod?: { def?: Record<string, unknown> } })?._zod
		?.def;
	if (def?.type !== "object") return null;
	const catchall = (def.catchall as { _zod?: { def?: { type?: string } } })
		?._zod?.def?.type;
	if (catchall !== "never") return null;
	return new Set(Object.keys(def.shape as Record<string, unknown>));
}

// API's contract-parity test separately proves every resolved contract is served.
describe("native MCP RPC endpoint parity", () => {
	it("maps every Home and aggregate RPC tool to a contract procedure", () => {
		const rpcTools = nativeRpcTools();
		expect(rpcTools.length).toBeGreaterThan(0);
		const missing = rpcTools.flatMap((tool) => {
			const endpoint = tool.config?.endpoint;
			return typeof endpoint === "string" && resolveContractEndpoint(endpoint)
				? []
				: [`${tool.toolId} -> ${String(endpoint)}`];
		});
		expect(missing).toEqual([]);
	});

	// Strict inputs reject unknown keys with a 400 (cro__add_work_item_comment
	// once sent authorType/authorId to workItems/addComment).
	it("sends only contract-declared static params to strict RPC inputs", () => {
		const unknown = nativeRpcTools().flatMap((tool) => {
			const endpoint = tool.config?.endpoint;
			const resolved =
				typeof endpoint === "string" ? resolveContractEndpoint(endpoint) : null;
			const keys = strictObjectKeys(resolved?.inputSchema);
			if (!keys) return [];
			const staticParams = (tool.config?.staticParams ?? {}) as Record<
				string,
				unknown
			>;
			return Object.keys(staticParams)
				.filter((key) => !HANDLER_OWNED_STATIC_KEYS.has(key) && !keys.has(key))
				.map((key) => `${tool.toolId} -> ${String(endpoint)}: ${key}`);
		});
		expect(unknown).toEqual([]);
	});
});
