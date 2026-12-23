import { resolveContractEndpoint } from "@tedix/api-contract/utils/contract-routers";
import { expect, it } from "vite-plus/test";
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
it("matches Home and aggregate RPC endpoints and static parameters to their contracts", () => {
	const rpcTools = nativeRpcTools();
	expect(rpcTools.length).toBeGreaterThan(0);
	const violations = rpcTools.flatMap(({ toolId, config }) => {
		const endpoint = config?.endpoint;
		const target = `${toolId} -> ${String(endpoint)}`;
		const resolved =
			typeof endpoint === "string" ? resolveContractEndpoint(endpoint) : null;
		if (!resolved) return [`${target}: missing procedure`];

		// workItems/addComment once returned 400 for extra authorType/authorId keys.
		const keys = strictObjectKeys(resolved.inputSchema);
		if (!keys) return [];
		return Object.keys(config?.staticParams ?? {})
			.filter((key) => !HANDLER_OWNED_STATIC_KEYS.has(key) && !keys.has(key))
			.map((key) => `${target}: unknown static parameter ${key}`);
	});
	expect(violations).toEqual([]);
});
