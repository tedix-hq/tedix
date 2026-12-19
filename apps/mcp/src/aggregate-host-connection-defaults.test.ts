import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const { getApiClient, mountMcp, buildMcpServer } = await vi.hoisted(
	async () => {
		const { createGatewayLedgerApi } = await import("../test/gateway-ledger");
		const getByDomain = vi.fn();
		const getBySlugWithTools = vi.fn();
		return {
			getByDomain,
			getBySlugWithTools,
			getApiClient: vi.fn(() => ({
				audit: createGatewayLedgerApi(),
				osTenant: {
					personalAgentSession: vi.fn(async () => ({
						status: "not_configured",
					})),
				},
				apps: {
					getByDomain,
					getBySlugWithTools,
				},
			})),
			mountMcp: vi.fn(
				async () =>
					new Response(JSON.stringify({ ok: true }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
			),
			buildMcpServer: vi.fn(async () => ({}) as unknown),
		};
	},
);

vi.mock("./lib/api-client", () => ({
	getApiClient,
}));

vi.mock("@tedix/mcp-shared/transport", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@tedix/mcp-shared/transport")>();
	return {
		...actual,
		mountMcp,
	};
});

vi.mock("./mcp/server-factory", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./mcp/server-factory")>();
	return {
		...actual,
		buildMcpServer,
	};
});

import { aggregateSurfaceCacheKey } from "./aggregate-surface-cache-key";
import { applyHostConnectionDefaultsToAggregateEntries } from "./aggregate-host-defaults";

describe("aggregate surface cache fingerprint", () => {
	it("isolates account slots in durable aggregate snapshots", () => {
		const entry = {
			slug: "outlook",
			connectionProviderId: "microsoft",
			connectionInstanceId: "11111111-1111-4111-8111-111111111111",
		};
		expect(aggregateSurfaceCacheKey([entry], "sha")).not.toBe(
			aggregateSurfaceCacheKey(
				[
					{
						...entry,
						connectionInstanceId: "22222222-2222-4222-8222-222222222222",
					},
				],
				"sha",
			),
		);
		expect(
			applyHostConnectionDefaultsToAggregateEntries([{ slug: "outlook" }], {
				connectionProviderId: "microsoft",
				connectionInstanceId: entry.connectionInstanceId,
			})[0],
		).toMatchObject({ connectionInstanceId: entry.connectionInstanceId });
	});

	it("does not inherit a host account across a different provider", () => {
		expect(
			applyHostConnectionDefaultsToAggregateEntries(
				[
					{
						slug: "mail",
						connectionProviderId: "microsoft",
						connectionScope: "user",
					},
				],
				{
					connectionProviderId: "google",
					connectionInstanceId: "11111111-1111-4111-8111-111111111111",
					connectionScope: "tenant",
				},
			)[0],
		).toEqual({
			slug: "mail",
			connectionProviderId: "microsoft",
			connectionScope: "user",
		});
	});
});

// A request's detached shard rebuild must finish before the next test resets
// the shared API mocks.
const pendingRequestTasks = new Set<Promise<unknown>>();
afterEach(async () => {
	while (pendingRequestTasks.size)
		await Promise.allSettled(pendingRequestTasks);
});
