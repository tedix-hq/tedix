import type {
	WorkItemDisposition,
	WorkItemKind,
} from "../schema/work-item-enums";

export interface WorkGraphDuplicateCluster {
	/** Oldest member (stable canonical) — others are linked as its duplicates. */
	canonicalWorkItemId: string;
	duplicateWorkItemIds: string[];
	/** Every member id, canonical first. */
	workItemIds: string[];
	normalizedTitle: string;
	/** `exact` = every member shares the normalized title; `jaccard` = near-match. */
	method: "exact" | "jaccard";
	suggestedAction: "link_duplicates";
}

// ============================================================================
// Deterministic title normalization + similarity (NO LLM, NO embeddings)
// ============================================================================

/**
 * Normalize a title for comparison: lowercase, strip punctuation to spaces,
 * collapse whitespace, trim. Unicode-aware so non-ASCII org titles compare
 * fairly. Pure/deterministic — the whole duplicate detector rests on this.
 */
export function normalizeWorkItemTitle(title: string): string {
	return title
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Token set of a normalized title. Exported as the single source of truth for
 * "how a normalized title becomes comparison tokens" so re-users (the campaign
 * decomposer's near-duplicate skip) share the steward's exact tokenization
 * rather than re-deriving it.
 */
export function tokenSet(normalized: string): Set<string> {
	return new Set(normalized.split(" ").filter(Boolean));
}

/** Token-set Jaccard similarity in [0,1]. Two empty sets are identical (1). */
export function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
	if (a.size === 0 && b.size === 0) return 1;
	let intersection = 0;
	for (const token of a) if (b.has(token)) intersection += 1;
	const union = a.size + b.size - intersection;
	return union === 0 ? 0 : intersection / union;
}

export interface ScannedItem {
	id: string;
	title: string;
	workKind: WorkItemKind;
	disposition: WorkItemDisposition;
	projectId: string | null;
	parentWorkItemId: string | null;
	createdAt: string;
	updatedAt: string | null;
}

interface DupCluster {
	contextKey: string;
	normalizedTitle: string;
	tokens: Set<string>;
	members: ScannedItem[];
	hasNearMatch: boolean;
}

/**
 * Greedy deterministic clustering over the scanned items sorted oldest-first, so
 * the first (canonical) member of each cluster is the ORIGINAL. An item joins the
 * first cluster it either exactly matches (normalized) or is Jaccard-similar to
 * at least `dupThreshold`; otherwise it seeds a new cluster. Items with an empty
 * normalized title are skipped (the naming detector owns `empty_title`).
 */
export function clusterDuplicateTitles(
	items: ScannedItem[],
	dupThreshold: number,
): WorkGraphDuplicateCluster[] {
	const sorted = [...items].sort((a, b) => {
		if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
		return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
	});

	const clusters: DupCluster[] = [];
	for (const item of sorted) {
		const normalized = normalizeWorkItemTitle(item.title);
		if (!normalized) continue;
		const tokens = tokenSet(normalized);
		// Duplicate prevention is sibling-scoped. The same action title can be
		// legitimate in two campaigns, two epics, or at different hierarchy tiers.
		const contextKey = [
			item.projectId ?? "no-project",
			item.parentWorkItemId ?? "root",
			item.workKind,
		].join(":");
		let placed = false;
		for (const cluster of clusters) {
			if (cluster.contextKey !== contextKey) continue;
			const exact = cluster.normalizedTitle === normalized;
			if (exact || jaccardSimilarity(tokens, cluster.tokens) >= dupThreshold) {
				cluster.members.push(item);
				if (!exact) cluster.hasNearMatch = true;
				placed = true;
				break;
			}
		}
		if (!placed) {
			clusters.push({
				contextKey,
				normalizedTitle: normalized,
				tokens,
				members: [item],
				hasNearMatch: false,
			});
		}
	}

	return clusters
		.filter((cluster) => cluster.members.length >= 2)
		.map((cluster) => {
			const ids = cluster.members.map((member) => member.id);
			return {
				canonicalWorkItemId: ids[0]!,
				duplicateWorkItemIds: ids.slice(1),
				workItemIds: ids,
				normalizedTitle: cluster.normalizedTitle,
				method: cluster.hasNearMatch ? "jaccard" : "exact",
				suggestedAction: "link_duplicates",
			} satisfies WorkGraphDuplicateCluster;
		});
}
