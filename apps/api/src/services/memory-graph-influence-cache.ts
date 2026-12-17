import type { GraphClient } from "../integrations/graph-db/neo4j";

export const INFLUENCE_CACHE_CAP = 100;
const INFLUENCE_CACHE_TTL_MS = 7_200_000;

export class InfluenceCache {
	private readonly entries = new Map<
		string,
		{ scores: Map<string, number>; fetchedAt: number }
	>();

	get size(): number {
		return this.entries.size;
	}

	invalidate(orgId?: string): void {
		if (orgId) this.entries.delete(orgId);
		else this.entries.clear();
	}

	async get(
		graph: Pick<GraphClient, "getInfluenceScores">,
		orgId: string,
	): Promise<Map<string, number>> {
		const cached = this.entries.get(orgId);
		if (cached && Date.now() - cached.fetchedAt < INFLUENCE_CACHE_TTL_MS)
			return cached.scores;
		if (cached) this.entries.delete(orgId);

		const rows = await graph.getInfluenceScores(orgId);
		const scores = new Map(rows.map((row) => [row.factId, row.pageRank]));

		// A concurrent fetch for this organization may have populated the cache.
		this.entries.delete(orgId);
		if (this.entries.size >= INFLUENCE_CACHE_CAP) {
			const oldest = this.entries.keys().next();
			if (!oldest.done) this.entries.delete(oldest.value);
		}
		this.entries.set(orgId, { scores, fetchedAt: Date.now() });
		return scores;
	}
}
