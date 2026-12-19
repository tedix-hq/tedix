/** Extract recurring action patterns from rationale records. */

export interface ContrastiveExamples {
	successes: Array<{
		action: string;
		rationale: string;
		outcome: string | null;
	}>;
	failures: Array<{
		action: string;
		rationale: string;
		outcome: string | null;
	}>;
}

export interface RationaleRecordInput {
	id?: string;
	action: string;
	rationale?: string;
	category: string;
	outcome?: string;
	outcomeStatus: string;
}

export interface RationalePattern {
	action: string;
	category: string;
	successCount: number;
	failureCount: number;
	/** IDs of all rationale records in this pattern cluster */
	recordIds: string[];
	records: RationaleRecordInput[];
	contrastive?: ContrastiveExamples;
}

/**
 * Filter rationale records to only those with a terminal outcome
 * ("success" | "failure"). Pending/unknown outcomes are excluded.
 */
export function filterCompleted(
	records: RationaleRecordInput[],
): RationaleRecordInput[] {
	return records.filter(
		(r) => r.outcomeStatus === "success" || r.outcomeStatus === "failure",
	);
}

/**
 * Minimum overlap-coefficient between a record's salient tokens and a cluster's
 * core tokens to merge them. 0.5 = the smaller of the two token sets must be at
 * least half-covered by the intersection.
 */
export const CLUSTER_SIMILARITY_THRESHOLD = 0.5;

/**
 * Generic / domain-ubiquitous tokens that carry no action signal. These appear
 * in nearly every rationale record, so keying on them shatters (or over-merges)
 * clusters. Dropped before similarity is computed. Deliberately conservative —
 * it removes filler and the most generic agent/workflow nouns, NOT action verbs
 * (authenticate, exchange, cancel, refund…) which ARE the clustering signal.
 */
const CLUSTER_STOPWORDS = new Set([
	"the",
	"a",
	"an",
	"and",
	"or",
	"but",
	"for",
	"with",
	"from",
	"into",
	"onto",
	"than",
	"then",
	"this",
	"that",
	"these",
	"those",
	"there",
	"here",
	"what",
	"when",
	"where",
	"which",
	"while",
	"because",
	"cannot",
	"could",
	"would",
	"should",
	"will",
	"shall",
	"must",
	"have",
	"has",
	"had",
	"been",
	"being",
	"they",
	"them",
	"their",
	"theirs",
	"using",
	"used",
	"does",
	"doing",
	"done",
	"made",
	"make",
	"need",
	"needs",
	"want",
	"wants",
	"take",
	"takes",
	"taking",
	"taken",
	"before",
	"after",
	"first",
	"next",
	"any",
	"all",
	"not",
	"yet",
	"still",
	"also",
	"only",
	"more",
	"most",
	"some",
	"such",
	// domain-ubiquitous nouns/roles — present in almost every retail rationale
	"agent",
	"assistant",
	"retail",
	"customer",
	"user",
	"account",
	"order",
	"orders",
	"item",
	"items",
	"action",
	"actions",
	"request",
	"requested",
	"requests",
	"step",
	"workflow",
	"process",
	"information",
	"details",
	"details",
	"number",
	"record",
]);

const ID_LIKE = /\d/;

/**
 * Salient tokens of an action string: lowercased alphanumerics, length > 3,
 * excluding numbers / IDs and {@link CLUSTER_STOPWORDS}. These are what the
 * similarity clustering compares — the action's *meaning-bearing* terms.
 */
export function salientTokens(action: string): Set<string> {
	const out = new Set<string>();
	for (const w of action
		.toLowerCase()
		.replace(/[^a-z0-9\s]/g, " ")
		.split(/\s+/)) {
		if (w.length <= 3) continue;
		if (ID_LIKE.test(w)) continue; // drop "w3916020", item ids, ZIP codes, etc.
		if (CLUSTER_STOPWORDS.has(w)) continue;
		out.add(w);
	}
	return out;
}

/**
 * Crude but deterministic stem: the 5-char prefix. Morphological variation in
 * this corpus lives almost entirely in suffixes, so the prefix unifies
 * authenticate / authentication / authenticating → "authe", exchange /
 * exchanging / exchanged → "excha", cancel / cancelling / cancellation →
 * "cance". No suffix-rule table needed and no cross-verb collisions in practice
 * (clustering is also category-partitioned and needs ≥50% overlap).
 */
function stem(token: string): string {
	return token.slice(0, 5);
}

/** Stemmed view of a salient-token set — what the clustering actually compares. */
function stemSet(tokens: Set<string>): Set<string> {
	const out = new Set<string>();
	for (const t of tokens) out.add(stem(t));
	return out;
}

/** |A ∩ B| / min(|A|, |B|) — robust to one set being much larger. */
function overlapCoefficient(a: Set<string>, b: Set<string>): number {
	if (a.size === 0 || b.size === 0) return 0;
	let inter = 0;
	const [small, large] = a.size <= b.size ? [a, b] : [b, a];
	for (const t of small) if (large.has(t)) inter++;
	return inter / small.size;
}

interface ClusterAcc extends RationalePattern {
	/** salient token set per member, parallel to records[] */
	tokenSets: Set<string>[];
}

/**
 * Core tokens of a cluster = tokens shared by ≥2 members once the cluster has
 * grown past a singleton. A singleton's core is its full salient set (so the
 * second similar record can match on any shared term). Requiring frequency ≥ 2
 * for multi-member clusters keeps one-off incidental tokens out of the matchable
 * signature, which prevents single-link chaining across unrelated records.
 */
function clusterCore(acc: ClusterAcc): Set<string> {
	if (acc.tokenSets.length === 1) return acc.tokenSets[0]!;
	const freq = new Map<string, number>();
	for (const ts of acc.tokenSets)
		for (const t of ts) freq.set(t, (freq.get(t) ?? 0) + 1);
	const core = new Set<string>();
	for (const [t, n] of freq) if (n >= 2) core.add(t);
	return core;
}

/**
 * Cluster rationale records into patterns by category + SEMANTIC token overlap.
 *
 * Records are partitioned by category, then greedily assigned to the existing
 * same-category cluster whose core tokens best overlap the record's salient
 * tokens (overlap-coefficient ≥ {@link CLUSTER_SIMILARITY_THRESHOLD}). This
 * recognizes that "authenticate the customer before any order action" and
 * "authenticate the customer first using email" are the SAME pattern even though
 * their literal wording differs — the previous first-3-words exact key shattered
 * such records into singletons, so nothing ever crossed the promotion gate.
 */
export function clusterByPattern(
	records: RationaleRecordInput[],
): RationalePattern[] {
	const byCategory = new Map<string, ClusterAcc[]>();

	for (const rec of records) {
		const tokens = stemSet(salientTokens(rec.action));
		const isSuccess = rec.outcomeStatus === "success";
		const clusters = byCategory.get(rec.category) ?? [];

		// Pick the best-matching existing cluster (highest overlap above threshold).
		let best: ClusterAcc | null = null;
		let bestScore = CLUSTER_SIMILARITY_THRESHOLD;
		for (const c of clusters) {
			const score = overlapCoefficient(tokens, clusterCore(c));
			if (score >= bestScore) {
				bestScore = score;
				best = c;
			}
		}

		if (best) {
			if (isSuccess) best.successCount++;
			else best.failureCount++;
			best.records.push(rec);
			best.tokenSets.push(tokens);
			if (rec.id) best.recordIds.push(rec.id);
		} else {
			clusters.push({
				action: rec.action,
				category: rec.category,
				successCount: isSuccess ? 1 : 0,
				failureCount: isSuccess ? 0 : 1,
				recordIds: rec.id ? [rec.id] : [],
				records: [rec],
				tokenSets: [tokens],
			});
			byCategory.set(rec.category, clusters);
		}
	}

	const out: RationalePattern[] = [];
	for (const clusters of byCategory.values()) {
		for (const c of clusters) {
			// Drop the internal tokenSets accumulator from the public shape.
			const { tokenSets: _drop, ...pattern } = c;
			out.push(pattern);
		}
	}
	return out;
}
