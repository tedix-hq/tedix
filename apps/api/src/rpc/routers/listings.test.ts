import { createRouterClient } from "@orpc/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { bindTestContexts } from "../test-context";
import { listingsContractRouter } from "./listings";

const reads = vi.hoisted(() => ({ app: vi.fn(), adapters: vi.fn() }));
vi.mock("@tedix/db/queries/app-records", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getAppByIdForOrganization: reads.app,
}));
vi.mock("@tedix/db/queries/adapters", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getEnabledAdapters: reads.adapters,
}));

const appId = "0b90b0e2-14da-4a34-bd35-a416ab604f25";
const organizationId = "10000000-0000-4000-8000-000000000001";
const { userContext } = bindTestContexts({
	url: "https://api.example/rpc/listings",
	organizationId,
});

describe("listings router", () => {
	it("does not load adapters for an app outside the caller's organization", async () => {
		reads.app.mockResolvedValue(null);
		const context = userContext({ permissions: ["apps:read"] });
		const client = createRouterClient(listingsContractRouter, { context });

		await expect(client.adapters({ appId })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(reads.app).toHaveBeenCalledWith(context.db, appId, organizationId);
		expect(reads.adapters).not.toHaveBeenCalled();
	});

	it("serves market and sort metadata through the authorized procedure", async () => {
		const client = createRouterClient(listingsContractRouter, {
			context: userContext({ permissions: ["apps:read"] }),
		});

		const { markets, sortOptions } = await client.markets();
		expect(markets).toContainEqual({
			code: "UK",
			name: "United Kingdom",
			currency: "GBP",
		});
		expect(sortOptions).toContainEqual({
			value: "price_asc",
			label: "Price Asc",
		});
	});
});
