import { afterEach, expect, it, vi } from "vite-plus/test";
import {
	INFLUENCE_CACHE_CAP,
	InfluenceCache,
} from "./memory-graph-influence-cache";

afterEach(() => vi.restoreAllMocks());

it("caps the number of organizations and evicts the oldest entry", async () => {
	const influenceCache = new InfluenceCache();
	const graph = { getInfluenceScores: vi.fn().mockResolvedValue([]) };

	for (let index = 0; index <= INFLUENCE_CACHE_CAP; index++) {
		await influenceCache.get(graph, `org-${index}`);
		expect(influenceCache.size).toBe(Math.min(index + 1, INFLUENCE_CACHE_CAP));
	}

	graph.getInfluenceScores.mockClear();
	await influenceCache.get(graph, "org-1");
	expect(graph.getInfluenceScores).not.toHaveBeenCalled();
	await influenceCache.get(graph, "org-0");
	expect(graph.getInfluenceScores).toHaveBeenCalledExactlyOnceWith("org-0");
	expect(influenceCache.size).toBe(INFLUENCE_CACHE_CAP);
});

it("removes an expired entry even when refreshing it fails", async () => {
	const now = vi.spyOn(Date, "now").mockReturnValue(0);
	const influenceCache = new InfluenceCache();
	const graph = { getInfluenceScores: vi.fn().mockResolvedValue([]) };
	await influenceCache.get(graph, "org-0");

	now.mockReturnValue(7_200_000);
	graph.getInfluenceScores.mockRejectedValueOnce(new Error("Unavailable"));
	await expect(influenceCache.get(graph, "org-0")).rejects.toThrow(
		"Unavailable",
	);
	expect(influenceCache.size).toBe(0);
});
