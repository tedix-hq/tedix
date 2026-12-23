import { describe, expect, it, vi } from "vite-plus/test";
import { searchCatalogApps } from "./catalog-search";
import {
	bulkUpsertCatalogApps,
	getOrCreateCatalogVectorClient,
} from "./catalog-vector";
import type { CatalogAiSearchInstance } from "./catalog-vector-types";

function clientWithSearch(
	search: CatalogAiSearchInstance["search"],
): CatalogAiSearchInstance {
	return {
		search,
		info: vi.fn(),
		update: vi.fn(),
		items: {
			upload: vi.fn(),
			uploadAndPoll: vi.fn(),
			delete: vi.fn(),
			list: vi.fn(),
		},
	};
}

describe("searchCatalogApps", () => {
	it("caps filtered searches at 50 and skips hits without metadata", async () => {
		const metadata = {
			id: "app-1",
			slug: "mail-tools",
			name: "Mail Tools",
			source: "official",
			connectorType: "MCP",
		};
		const search = vi
			.fn<CatalogAiSearchInstance["search"]>()
			.mockResolvedValue({
				search_query: "email automation",
				chunks: [
					{
						id: "orphan",
						type: "text",
						score: 0.9,
						text: "orphan",
						item: { key: "orphan.txt" },
					},
					{
						id: "chunk-1",
						type: "text",
						score: 0.82,
						text: "Mail tools",
						item: { key: "catalog:app-1.txt", metadata },
					},
				],
			});
		const client = clientWithSearch(search);

		await expect(
			searchCatalogApps(client, "email automation", {
				connectorType: "MCP",
				source: "official",
				topK: 72,
			}),
		).resolves.toEqual([{ id: "app-1", score: 0.82, metadata }]);
		expect(search.mock.calls[0]?.[0]).toMatchObject({
			query: "email automation",
			ai_search_options: {
				retrieval: {
					max_num_results: 50,
					filters: { source: "official", connectorType: "MCP" },
				},
			},
		});
	});
});

describe("bulkUpsertCatalogApps", () => {
	it("recovers throttled uploads without replaying accepted items", async () => {
		vi.useFakeTimers();
		try {
			const client = clientWithSearch(vi.fn());
			vi.mocked(client.info).mockResolvedValue({ custom_metadata: [] });
			const accepted = { id: "item", key: "item", status: "queued" };
			vi.mocked(client.items.upload)
				.mockResolvedValueOnce(accepted)
				.mockRejectedValueOnce(new Error("You are being rate limited."))
				.mockResolvedValue(accepted);
			const pending = bulkUpsertCatalogApps(client, [
				{ id: "first", name: "First", connectorType: "MCP" },
				{ id: "second", name: "Second", connectorType: "MCP" },
			]);
			await vi.advanceTimersByTimeAsync(0);
			expect(client.items.upload).toHaveBeenCalledTimes(2);
			await vi.runAllTimersAsync();
			expect(await pending).toEqual({ upserted: 2, failed: 0 });
			expect(
				vi.mocked(client.items.upload).mock.calls.map((call) => call[0]),
			).toEqual([
				"catalog:first.txt",
				"catalog:second.txt",
				"catalog:second.txt",
			]);
		} finally {
			vi.useRealTimers();
		}
	});
	it("counts permanent upload failures without retrying them", async () => {
		const client = clientWithSearch(vi.fn());
		vi.mocked(client.info).mockResolvedValue({ custom_metadata: [] });
		vi.mocked(client.items.upload).mockRejectedValue(
			new Error("Invalid document"),
		);
		const result = await bulkUpsertCatalogApps(client, [
			{ id: "bad", name: "Bad", connectorType: "MCP" },
		]);
		expect(result).toEqual({ upserted: 0, failed: 1 });
		expect(client.items.upload).toHaveBeenCalledTimes(1);
	});
	it("ends a persistently throttled page after bounded retries", async () => {
		vi.useFakeTimers();
		try {
			const client = clientWithSearch(vi.fn());
			vi.mocked(client.info).mockResolvedValue({ custom_metadata: [] });
			const throttle = Object.assign(new Error("busy"), { status: 429 });
			vi.mocked(client.items.upload).mockRejectedValue(throttle);
			const pending = expect(
				bulkUpsertCatalogApps(client, [
					{ id: "a", name: "A", connectorType: "MCP" },
				]),
			).rejects.toBe(throttle);
			await vi.runAllTimersAsync();
			await pending;
			expect(client.items.upload).toHaveBeenCalledTimes(4);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("getOrCreateCatalogVectorClient", () => {
	it("releases the probed handle it does not return", async () => {
		const released = vi.fn();
		const probed = {
			...clientWithSearch(vi.fn()),
			[Symbol.dispose]: released,
			info: vi.fn().mockRejectedValue(new Error("ai_search_not_found")),
		};
		const created = clientWithSearch(vi.fn());
		const AI_SEARCH = {
			get: vi.fn(() => probed),
			create: vi.fn(async () => created),
		};

		await expect(getOrCreateCatalogVectorClient({ AI_SEARCH })).resolves.toBe(
			created,
		);
		expect(released).toHaveBeenCalledTimes(1);

		const kept = vi.fn();
		const existing = {
			...clientWithSearch(vi.fn()),
			[Symbol.dispose]: kept,
			info: vi.fn().mockResolvedValue({}),
		};
		await expect(
			getOrCreateCatalogVectorClient({
				AI_SEARCH: { ...AI_SEARCH, get: () => existing },
			}),
		).resolves.toBe(existing);
		expect(kept).not.toHaveBeenCalled();
	});
});
