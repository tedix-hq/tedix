import { describe, expect, it, vi } from "vite-plus/test";
import { extractCredentialBoundCallables } from "../src/runtime-credential-bound";
import { createRuntimeSyncHost, ensureSynced } from "../src/runtime-sync";

describe("extractCredentialBoundCallables", () => {
	it("returns only callables authorized for the resolved credential", () => {
		expect(
			extractCredentialBoundCallables({
				results: [
					{
						callable: "work.review_work_item_evidence",
						authorized: false,
						missingScopes: ["mcp:work.admin"],
					},
					{ callable: "work.complete_work_item", authorized: true },
				],
			}),
		).toEqual(["work.complete_work_item"]);
	});
});

it("logs one structured sync failure timed independently of other servers", async () => {
	vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
	try {
		const warn = vi.fn();
		const slowServer = {
			serverId: "slow",
			url: "https://slow.example/mcp",
			transport: "streamable-http" as const,
		};
		const host = createRuntimeSyncHost(
			{
				listConnections: () => [],
				connectStatelessSnapshot: vi.fn(),
				async connect(serverId) {
					if (serverId === "failed") {
						await new Promise((resolve) => setTimeout(resolve, 10));
						throw new DOMException("Aborted", "TimeoutError");
					}
					await new Promise((resolve) => setTimeout(resolve, 30));
					return { ...slowServer, connectedAt: new Date().toISOString() };
				},
			},
			{
				connectTimeoutMs: 100,
				platform: {
					listServers: async () => [
						{
							...slowServer,
							serverId: "failed",
							url: "https://failed.example/mcp",
						},
						slowServer,
					],
					resolveCredentials: vi.fn(),
				},
			},
			{ warn },
		);

		const sync = ensureSynced(host);
		await vi.advanceTimersByTimeAsync(30);
		await sync;

		expect(warn.mock.calls).toEqual([
			[
				{
					event: "mcp_client.sync_connect_failed",
					serverId: "failed",
					elapsedMs: 10,
					connectTimeoutMs: 100,
					errorName: "TimeoutError",
				},
			],
		]);
	} finally {
		vi.useRealTimers();
	}
});
