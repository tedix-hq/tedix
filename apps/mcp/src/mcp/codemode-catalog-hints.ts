import type { CatalogToolEntry } from "./codemode-catalog-entries";
import {
	normalizeSearchTerms,
	searchQueryTerms,
} from "./codemode-catalog-query";
import { catalogSearchesSchemas } from "./codemode-catalog-schema-index";
import { namedAppBonus, scoreCatalogSearch } from "./codemode-catalog-search";

export function nearestCatalogNamespaces(
	query: string,
	catalog: Record<string, Record<string, CatalogToolEntry>>,
	platformNamespaces?: ReadonlySet<string>,
): Array<{
	namespace: string;
	score: number;
	tools: number;
	sampleTools: string[];
}> {
	const terms = searchQueryTerms(query);
	// Hints read the whole catalog, so they follow its size rule even when the
	// ranked search was namespace-filtered.
	const scoreSchema = catalogSearchesSchemas(catalog);
	// for...in, not Object.entries/keys: every search reads all 16k Connect
	// rows here, and the per-row pair arrays were most of this hint's garbage.
	const ranked: Array<{
		namespace: string;
		score: number;
		tools: number;
		sampleTools: string[];
	}> = [];
	for (const namespace in catalog) {
		const tools = catalog[namespace]!;
		const appBonus = namedAppBonus(terms, namespace, tools);
		let score = 0;
		let count = 0;
		const sampleTools: string[] = [];
		for (const toolName in tools) {
			if (count++ < 5) sampleTools.push(toolName);
			const match = scoreCatalogSearch(
				terms,
				namespace,
				toolName,
				tools[toolName]!,
				scoreSchema,
				platformNamespaces?.has(namespace),
				appBonus,
			);
			if (match && match.score > score) score = match.score;
		}
		if (score === 0) {
			score = fuzzyNamespaceScore(terms, namespace, tools);
		}
		if (score > 0) ranked.push({ namespace, score, tools: count, sampleTools });
	}
	return ranked
		.sort((a, b) => b.score - a.score || a.namespace.localeCompare(b.namespace))
		.slice(0, 8);
}

/**
 * Distinct name tokens of one namespace record, kept for the life of the
 * request's catalog so repeated searches in one run reuse them.
 *
 * Every search that missed a namespace used to join, split and edit-compare
 * all of its tool-name tokens, one fresh row array per comparison: about
 * 137 MB of garbage for one search over a local 16k-tool benchmark catalog;
 * Connect `discover.search` failed with Cloudflare 1102 (5 Nov). Only distinct tokens
 * within two characters of a term's length can score, so only those are
 * compared; the score is unchanged.
 */
const namespaceFuzzyTokens = new WeakMap<object, string[]>();

function fuzzyNamespaceScore(
	terms: string[],
	namespace: string,
	tools: Record<string, unknown>,
): number {
	let candidates = namespaceFuzzyTokens.get(tools);
	if (!candidates) {
		const tokens = new Set(normalizeSearchTerms(namespace));
		for (const toolName in tools) {
			for (const token of normalizeSearchTerms(toolName)) tokens.add(token);
		}
		candidates = [...tokens];
		namespaceFuzzyTokens.set(tools, candidates);
	}
	let score = 0;
	for (const term of terms) {
		let best = Number.POSITIVE_INFINITY;
		for (const candidate of candidates) {
			if (Math.abs(candidate.length - term.length) > 2) continue;
			best = Math.min(best, editDistance(term, candidate, 2));
			if (best === 0) break;
		}
		if (best <= 2) score += 2 - best + 1;
	}
	return score;
}

// Two reused rows: catalog-wide hints compare thousands of tokens per search.
let editRows = [new Int32Array(64), new Int32Array(64)];

/**
 * Levenshtein distance. With `max`, returns `max + 1` as soon as every
 * distance in a row exceeds it, since the final distance cannot be smaller.
 */
export function editDistance(
	left: string,
	right: string,
	max = Number.POSITIVE_INFINITY,
): number {
	if (editRows[0]!.length <= right.length) {
		const size = right.length * 2 + 1;
		editRows = [new Int32Array(size), new Int32Array(size)];
	}
	let [previous, current] = editRows as [Int32Array, Int32Array];
	for (let j = 0; j <= right.length; j++) previous[j] = j;
	for (let i = 1; i <= left.length; i++) {
		current[0] = i;
		let rowMin = i;
		for (let j = 1; j <= right.length; j++) {
			const cost = left.charCodeAt(i - 1) === right.charCodeAt(j - 1) ? 0 : 1;
			const value = Math.min(
				current[j - 1]! + 1,
				previous[j]! + 1,
				previous[j - 1]! + cost,
			);
			current[j] = value;
			if (value < rowMin) rowMin = value;
		}
		if (rowMin > max) return max + 1;
		[previous, current] = [current, previous];
	}
	return previous[right.length]!;
}

export function suggestedCatalogQueries(
	terms: string[],
	catalog: Record<string, Record<string, CatalogToolEntry>>,
): string[] {
	const namespaceTerms = new Set<string>();
	for (const namespace of Object.keys(catalog)) {
		for (const term of normalizeSearchTerms(namespace))
			namespaceTerms.add(term);
	}
	const shared = terms.filter((term) => namespaceTerms.has(term)).slice(0, 3);
	return Array.from(
		new Set([
			...(shared.length > 0 ? [shared.join(" ")] : []),
			terms.slice(0, 3).join(" "),
			terms.slice(-3).join(" "),
		]),
	).filter(Boolean);
}
