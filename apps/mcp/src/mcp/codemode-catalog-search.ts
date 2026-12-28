import {
	type CatalogSearchMatch,
	type CatalogToolEntry,
	SHARED_CATALOG_PROJECTION,
} from "./codemode-catalog-entries";
import {
	normalizeSearchTerms,
	normalizeSearchText,
	textContains,
} from "./codemode-catalog-query";
import { schemaContains } from "./codemode-catalog-schema-index";

/**
 * Indexed prefix of tool descriptions. Vendor tools ship multi-KB REST
 * doc dumps; their tails add CPU without changing which tools rank first.
 */
const CATALOG_SEARCH_DESCRIPTION_CHARS = 4_000;

/**
 * Scoring reads each entry's own fields; it never builds normalized copies.
 * A query term is lowercase `[a-z0-9]+`, and normalization only lowercases and
 * turns every other character into a space, so a case-insensitive substring
 * test on the raw text answers the same as one on its normalized copy.
 *
 * The Connect catalog (16k tools across 111 namespaces) once cached a
 * normalized copy of every description and stringified input schema for the
 * whole request. On a cold isolate that pushed the Worker past its memory
 * limit and failed `discover.search` with Cloudflare 1102 (26 Oct). Fields
 * are now tested in descending weight order, stopping at the first that
 * decides a term; the schema is walked, never serialized, and only for a term
 * no other field matched. Each entry keeps one small match record per query so
 * nearest-namespace hints reuse the ranking pass instead of scoring again.
 */
const termPatterns = new Map<string, RegExp>();

type PreparedSearchTerm = {
	term: string;
	variants: string[];
	patterns: RegExp[];
	word: RegExp;
	cacheKey: string;
};

/**
 * Terms of one or two characters match only a whole word: "by" must not hit
 * every `byline` tool, nor "7" every `v7` endpoint.
 */
const WHOLE_WORD_TERM_CHARS = 2;

function termPattern(variant: string): RegExp {
	let pattern = termPatterns.get(variant);
	if (!pattern) {
		if (termPatterns.size >= 256) termPatterns.clear();
		const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		pattern = new RegExp(
			variant.length <= WHOLE_WORD_TERM_CHARS
				? `(?<![a-z0-9])${escaped}(?![a-z0-9])`
				: escaped,
			"i",
		);
		termPatterns.set(variant, pattern);
	}
	return pattern;
}

const preparedTerms = new WeakMap<
	string[],
	{ query: string; terms: PreparedSearchTerm[] }
>();

function prepareSearchTerms(
	terms: string[],
	query: string,
): PreparedSearchTerm[] {
	const cached = preparedTerms.get(terms);
	if (cached?.query === query) return cached.terms;
	const prepared = terms.map((term) => {
		const variants = searchTermVariants(term);
		const patterns = variants.map(termPattern);
		return {
			term,
			variants,
			patterns,
			word: new RegExp(
				`(?:^|[^a-z0-9])(?:${patterns.map((p) => p.source).join("|")})s?(?:$|[^a-z0-9])`,
				"i",
			),
			cacheKey: variants.join("\0"),
		};
	});
	preparedTerms.set(terms, { query, terms: prepared });
	return prepared;
}

const namespaceTokenCache = new Map<string, ReadonlySet<string>>();

function namespaceTokens(namespace: string): ReadonlySet<string> {
	let tokens = namespaceTokenCache.get(namespace);
	if (!tokens) {
		if (namespaceTokenCache.size >= 1_024) namespaceTokenCache.clear();
		tokens = new Set(normalizeSearchText(namespace).split(" ").filter(Boolean));
		namespaceTokenCache.set(namespace, tokens);
	}
	return tokens;
}

function scoringFieldWeight(
	toolName: string,
	meta: CatalogToolEntry,
	term: PreparedSearchTerm,
	best: number,
	scoreSchema: boolean,
): number {
	const patterns = term.patterns;
	if (best < 12 && textContains(toolName, patterns)) return 12;
	if (best < 10 && textContains(meta.callable, patterns)) return 10;
	if (best < 8 && textContains(meta.name, patterns)) return 8;
	if (best < 8 && textContains(meta.displayName, patterns)) return 8;
	if (
		best < 4 &&
		textContains(meta.description, patterns, CATALOG_SEARCH_DESCRIPTION_CHARS)
	) {
		return 4;
	}
	if (best < 1 && scoreSchema && schemaContains(meta.parameters, term))
		return 1;
	return best;
}

/**
 * Namespace is the highest-signal field, but a substring-only hit (e.g. the
 * query "tedi" inside the tenant suffix "tedix" across ~40 external app
 * namespaces) used to win at full weight and drown real results. So a
 * full-TOKEN namespace match keeps 14, while a substring-only match is demoted
 * below toolName (12).
 */
function namespaceWeight(
	namespace: string,
	variants: readonly string[],
	patterns: readonly RegExp[],
): number {
	if (!textContains(namespace, patterns)) return 0;
	const tokens = namespaceTokens(namespace);
	return variants.some((variant) => tokens.has(variant)) ? 14 : 6;
}

const lastCatalogMatch = new WeakMap<
	CatalogToolEntry,
	{
		query: string;
		namespace: string;
		toolName: string;
		scoreSchema: boolean;
		match: CatalogSearchMatch | null;
	}
>();

// One shared key string per query, so 16k match records add no strings. The
// terms array is reused for every row of a search, so join it once.
let lastQueryTerms: readonly string[] | undefined;
let lastQueryKey = "";

function queryKey(terms: readonly string[]): string {
	if (terms === lastQueryTerms) return lastQueryKey;
	const key = terms.join(" ");
	if (key !== lastQueryKey) lastQueryKey = key;
	lastQueryTerms = terms;
	return lastQueryKey;
}

export function scoreCatalogSearch(
	terms: string[],
	namespace: string,
	toolName: string,
	meta: CatalogToolEntry,
	scoreSchema = true,
): CatalogSearchMatch | null {
	if (terms.length === 0) {
		return { score: 1, matchedTerms: [], unmatchedTerms: [] };
	}
	const query = queryKey(terms);
	// Rows minted by buildCatalogProvider carry a reference to the shared
	// cachedCatalogProjection descriptor. Keying the match on it reuses the
	// score across every server built from the same source revision; the
	// caller-private row itself would rescore per request.
	const matchKey =
		(meta as { [SHARED_CATALOG_PROJECTION]?: CatalogToolEntry })[
			SHARED_CATALOG_PROJECTION
		] ?? meta;
	const cached = lastCatalogMatch.get(matchKey);
	if (
		cached?.query === query &&
		cached.namespace === namespace &&
		cached.toolName === toolName &&
		cached.scoreSchema === scoreSchema
	) {
		return cached.match;
	}
	const match = computeCatalogSearch(
		terms,
		query,
		namespace,
		toolName,
		meta,
		scoreSchema,
	);
	lastCatalogMatch.set(matchKey, {
		query,
		namespace,
		toolName,
		scoreSchema,
		match,
	});
	return match;
}

// A leading action can distinguish a lookup from a mutation even when
// both descriptions mention the same objects. Never expand the candidate set.
const actionNames = new Map<string, RegExp>([
	["show", /^(list|get|read|search)_/],
	["find", /^(search|list|get)_/],
	["look", /^(search|list|get)_/],
	["view", /^(get|read|list)_/],
	["open", /^(get|read|open)_/],
	["make", /^(create|add)_/],
	["new", /^create_/],
	["change", /^(update|set|patch)_/],
	["edit", /^(update|edit|patch)_/],
	["remove", /^(remove|delete)_/],
	["download", /^(download|export)_/],
]);

function computeCatalogSearch(
	terms: string[],
	query: string,
	namespace: string,
	toolName: string,
	meta: CatalogToolEntry,
	scoreSchema: boolean,
): CatalogSearchMatch | null {
	let score = 0;
	let nameHits = 0;
	// Most rows match no term; they allocate no term lists.
	let matchedTerms: string[] | undefined;
	let unmatchedTerms: string[] | undefined;
	const prepared = prepareSearchTerms(terms, query);
	for (let index = 0; index < prepared.length; index++) {
		const term = prepared[index]!;
		let best = namespaceWeight(namespace, term.variants, term.patterns);
		best = scoringFieldWeight(toolName, meta, term, best, scoreSchema);
		if (best > 0) {
			// A partial name hit still helps discovery, but "all" inside
			// "install" should not outweigh the description of a list tool.
			if (best >= 12) {
				if (term.word.test(toolName)) nameHits++;
				else if (best === 12) best = 3;
			}
			score += best;
			if (!matchedTerms) {
				matchedTerms = [];
				unmatchedTerms = prepared.slice(0, index).map((prior) => prior.term);
			}
			matchedTerms.push(term.term);
		} else {
			unmatchedTerms?.push(term.term);
		}
	}
	if (!matchedTerms || !unmatchedTerms) return null;
	score += Math.round((matchedTerms.length / terms.length) * 20);
	if (terms.length > 1) {
		const action = terms[0]!;
		if (
			matchedTerms.length > 1 &&
			toolName.startsWith(action) &&
			toolName[action.length] === "_"
		)
			score += 14;
		else if (actionNames.get(action)?.test(toolName)) score += 12;
		if (nameHits) {
			let words = 1;
			for (let i = 0; i < toolName.length; i++)
				if (toolName[i] === "_") words++;
			score += (16 * nameHits) / words;
		}
	}
	// A name token equal to a term contains it, so a name that misses any term
	// as a substring cannot earn either bonus below. Most matched rows miss one;
	// testing first skips tokenizing their names.
	let toolNamesQuery = false;
	if (containsEveryTerm(toolName, prepared)) {
		// When the name contains every query term, favour names devoted to those
		// terms over longer vendor names. Count repeated tokens in the denominator.
		const nameTokens = normalizeSearchText(toolName).split(" ").filter(Boolean);
		const nameTokenSet = new Set(nameTokens);
		if (terms.every((term) => nameTokenSet.has(term))) {
			score += (terms.length / nameTokens.length) * 16;
			// Every term can hit a high-weight field of a sibling tool too ("list
			// tedis" scores tedis.list_addresses like tedis.list_tedis), so a query
			// that IS the tool's name must outrank its namespace neighbours.
			toolNamesQuery = nameTokenSet.size === terms.length;
		}
	}
	let callableNamesQuery = false;
	if (!toolNamesQuery && containsEveryTerm(meta.callable, prepared)) {
		const callableTokens = new Set(normalizeSearchTerms(meta.callable ?? ""));
		callableNamesQuery =
			callableTokens.size === terms.length &&
			terms.every((term) => callableTokens.has(term));
	}
	if (toolNamesQuery || callableNamesQuery) score += 20;
	return { score, matchedTerms, unmatchedTerms };
}

/** Whether `text` contains every term itself (not a plural variant). */
function containsEveryTerm(
	text: string | undefined,
	prepared: readonly PreparedSearchTerm[],
): boolean {
	if (!text) return false;
	for (let index = 0; index < prepared.length; index++) {
		if (!prepared[index]!.patterns[0]!.test(text)) return false;
	}
	return true;
}

function searchTermVariants(term: string): string[] {
	const variants = new Set([term]);
	if (term.length > 4 && term.endsWith("s")) variants.add(term.slice(0, -1));
	if (term.length > 4 && term.endsWith("ies")) {
		variants.add(`${term.slice(0, -3)}y`);
	}
	return [...variants];
}
