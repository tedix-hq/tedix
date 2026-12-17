import { expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { purgeMcpDiscoveryCache } from "./app-discovery-cache";

it("logs an HTTP purge failure without rejecting", async () => {
	const appId = "6f0a49a2-8c5f-4d0b-a2e6-1f2d3c4b5a69";
	const env = {
		MCP_SERVICE: { fetch: async () => new Response(null, { status: 500 }) },
	} as BaseContext["env"];
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		await expect(
			purgeMcpDiscoveryCache(env, appId, []),
		).resolves.toBeUndefined();
		expect(log).toHaveBeenCalledWith(expect.any(String), {
			appId,
			status: 500,
		});
	} finally {
		log.mockRestore();
	}
});
