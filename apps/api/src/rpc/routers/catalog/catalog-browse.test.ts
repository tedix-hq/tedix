import { createRouterClient } from "@orpc/server";
import { listCatalogBrowsePage } from "@tedix/db/queries/catalog/browse-page";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { listCatalog } from "./catalog-browse";

vi.mock("@tedix/db/queries/catalog/browse-page", () => ({
	listCatalogBrowsePage: vi
		.fn()
		.mockResolvedValue({ apps: [], total: 0, roundTrips: 1 }),
}));

const search = vi.fn().mockResolvedValue({ chunks: [] });
const get = vi.fn(() => ({ search }));
const context = {
	authType: "apikey",
	apiKey: {
		id: "api-key-1",
		name: "test",
		organizationId: "org-1",
		scopes: ["*"],
	},
	db: {},
	env: {
		AI_SEARCH: { get },
		DB: {},
		TEDIX_FLEET_AUTHORITY_MODE: "co-located",
		CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
	},
	headers: new Headers(),
	organizationId: "org-1",
} as unknown as BaseContext;
const client = createRouterClient({ listCatalog }, { context });

describe("catalog semantic search pagination", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("caps provider results for the last eligible offset", async () => {
		await client.listCatalog({ search: "mail", offset: 49, limit: 200 });

		expect(search).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				ai_search_options: expect.objectContaining({
					retrieval: expect.objectContaining({ max_num_results: 50 }),
				}),
			}),
		);
	});

	it.each([50, 10_000])("uses D1 directly at offset %s", async (offset) => {
		await client.listCatalog({ search: "mail", offset, limit: 200 });

		expect(get).not.toHaveBeenCalled();
		expect(listCatalogBrowsePage).toHaveBeenCalledExactlyOnceWith(
			context.db,
			expect.objectContaining({ search: "mail", offset, limit: 200 }),
		);
	});
});
