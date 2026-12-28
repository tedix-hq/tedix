import { PLATFORM_NAMESPACE_MERGES } from "@tedix/api-contract/utils/platform-namespaces";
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
import {
	isEverydayWord,
	leadsWithAction,
	platformWords,
} from "./codemode-catalog-vocabulary";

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
	/** Matches a two-word Tedix name such as `work_item`. */
	phrase: RegExp | undefined;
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

type PreparedTerms = { query: string; terms: PreparedSearchTerm[] };
const preparedTerms = new WeakMap<string[], PreparedTerms>();
// Tedix's own rows also match Tedix's names for the everyday words.
const preparedPlatformTerms = new WeakMap<string[], PreparedTerms>();

function prepareSearchTerms(
	terms: string[],
	query: string,
	platform: boolean,
): PreparedSearchTerm[] {
	const cache = platform ? preparedPlatformTerms : preparedTerms;
	const cached = cache.get(terms);
	if (cached?.query === query) return cached.terms;
	const prepared = terms.map((term) => {
		const variants = searchTermVariants(term);
		if (platform) variants.push(...platformWords(term));
		const patterns = variants.map(termPattern);
		const phrases = variants.filter((variant) => variant.includes("_"));
		return {
			term,
			variants,
			patterns,
			word: new RegExp(
				`(?:^|[^a-z0-9])(?:${patterns.map((p) => p.source).join("|")})s?(?:$|[^a-z0-9])`,
				"i",
			),
			phrase: phrases.length
				? new RegExp(`^(?:${phrases.join("|")})s?$`)
				: undefined,
			cacheKey: variants.join("\0"),
		};
	});
	cache.set(terms, { query, terms: prepared });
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
		platform: boolean;
		appBonus: number;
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
	/** One of Tedix's own tools, as opposed to a connected app's or a skill. */
	platform = false,
	/** From `namedAppBonus`, for a connected app's tool. */
	appBonus = 0,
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
		cached.scoreSchema === scoreSchema &&
		cached.platform === platform &&
		cached.appBonus === appBonus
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
		platform,
		appBonus,
	);
	lastCatalogMatch.set(matchKey, {
		query,
		namespace,
		toolName,
		scoreSchema,
		platform,
		appBonus,
		match,
	});
	return match;
}

/**
 * Without an app's name, a request means Tedix: "leave a comment on a task" is
 * the task here, so another app's tool must match clearly better. Naming the
 * app, or most of a recorded skill's name, outweighs that: "add a task in
 * todoist" means Todoist.
 */
const PLATFORM_BONUS = 16;
const NAMED_SOURCE_BONUS = 48;

/** Lifts the named product over the same vendor's other apps. */
const NAMED_PRODUCT_BONUS = 16;

const platformNouns = new Set([
	"tedix",
	...Object.entries(PLATFORM_NAMESPACE_MERGES).flat(),
]);

/** Whether a namespace word can name an app, unlike "support" or "find". */
function canNameApp(word: string): boolean {
	return !platformNouns.has(word) && !isEverydayWord(word);
}

/**
 * How strongly the request names a connected app. The first word of its
 * namespace is the vendor: "todoist" for `todoist_tedix`, but "google" for
 * eight apps. A later word names the app on its own only when most of the
 * app's tools describe themselves with it: "gmail" does for
 * `google_gmail_tedix`, "free" does not for `beta_free_qa`.
 */
export function namedAppBonus(
	terms: readonly string[],
	namespace: string,
	tools: Readonly<Record<string, CatalogToolEntry>>,
): number {
	const [vendor, ...products] = namespace.split("_");
	const named = products.filter((word) => terms.includes(word));
	if (terms.includes(vendor!) && canNameApp(vendor!))
		return NAMED_SOURCE_BONUS + (named.length ? NAMED_PRODUCT_BONUS : 0);
	return named.some((word) => canNameApp(word) && mostDescribe(tools, word))
		? NAMED_SOURCE_BONUS
		: 0;
}

function mostDescribe(
	tools: Readonly<Record<string, CatalogToolEntry>>,
	word: string,
): boolean {
	const pattern = new RegExp(`(?<![a-z0-9])${word}(?![a-z0-9])`, "i");
	let total = 0;
	let hits = 0;
	for (const name in tools) {
		total++;
		if (pattern.test(tools[name]!.description)) hits++;
	}
	return hits * 2 > total;
}

/** The share of a name's words the query accounts for, ignoring a bare `os`. */
function nameCoverage(
	name: string,
	prepared: readonly PreparedSearchTerm[],
	actionFits: boolean,
): { share: number; last: boolean } {
	const words = name.toLowerCase().split(/[^a-z0-9]+/);
	let total = 0;
	let hits = 0;
	let last = false;
	for (let index = 0; index < words.length; index++) {
		const word = words[index]!;
		if (word === "os") continue;
		const before = index > 0 ? `${words[index - 1]}_${word}` : undefined;
		const after =
			index + 1 < words.length ? `${word}_${words[index + 1]}` : undefined;
		last = index === 0 && actionFits;
		for (let term = 0; !last && term < prepared.length; term++) {
			const { word: pattern, phrase } = prepared[term]!;
			// `work_item` is one thing spelled as two words.
			last =
				pattern.test(word) ||
				(phrase !== undefined &&
					((before !== undefined && phrase.test(before)) ||
						(after !== undefined && phrase.test(after))));
		}
		total++;
		if (last) hits++;
	}
	return { share: total ? hits / total : 0, last };
}

function computeCatalogSearch(
	terms: string[],
	query: string,
	namespace: string,
	toolName: string,
	meta: CatalogToolEntry,
	scoreSchema: boolean,
	platform: boolean,
	appBonus: number,
): CatalogSearchMatch | null {
	let score = 0;
	let nameHits = 0;
	let actionWeight = 0;
	// Most rows match no term; they allocate no term lists.
	let matchedTerms: string[] | undefined;
	let unmatchedTerms: string[] | undefined;
	const prepared = prepareSearchTerms(terms, query, platform);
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
			if (index === 0) actionWeight = best;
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
	let actionFits = false;
	if (terms.length > 1) {
		const action = terms[0]!;
		// The action alone never makes a match: "show" fits every list tool.
		actionFits =
			(matchedTerms.length > 1 || matchedTerms[0] !== action) &&
			leadsWithAction(toolName, action);
		if (actionFits) {
			score += 12 + Math.max(0, 11 - actionWeight);
			if (!actionWeight) {
				matchedTerms.unshift(action);
				unmatchedTerms.shift();
			}
			if (toolName.startsWith("list_") && terms.some(isPlural)) score += 4;
		}
		// The object follows the action: "comments" in "show the comments on
		// this task".
		if (prepared[1]!.word.test(toolName)) score += 8;
	}
	// The last word of a name says what the tool returns or changes: a comment,
	// not the work item it belongs to.
	const coverage = nameHits
		? nameCoverage(toolName, prepared, actionFits)
		: undefined;
	if (coverage) score += 16 * coverage.share + (coverage.last ? 6 : 0);
	score += Math.round((matchedTerms.length / terms.length) * 20);
	if (platform) score += PLATFORM_BONUS;
	else if (namespace !== "skills") score += appBonus;
	else if (coverage && nameHits > 1 && coverage.share > 0.5)
		score += NAMED_SOURCE_BONUS;
	// A name token equal to a term contains it, so a name that misses any term
	// as a substring cannot be the query. Most matched rows miss one; testing
	// first skips tokenizing their names.
	let toolNamesQuery = false;
	if (containsEveryTerm(toolName, prepared)) {
		// Every term can hit a high-weight field of a sibling tool too ("list
		// tedis" scores tedis.list_addresses like tedis.list_tedis), so a query
		// that IS the tool's name must outrank its namespace neighbours.
		const nameTokens = new Set(normalizeSearchTerms(toolName));
		toolNamesQuery =
			nameTokens.size === terms.length &&
			terms.every((term) => nameTokens.has(term));
	}
	let callableNamesQuery = false;
	if (!toolNamesQuery && containsEveryTerm(meta.callable, prepared)) {
		const callableTokens = new Set(normalizeSearchTerms(meta.callable ?? ""));
		callableNamesQuery =
			callableTokens.size === terms.length &&
			terms.every((term) => callableTokens.has(term));
	}
	if (toolNamesQuery || callableNamesQuery) score += 20;
	// The same words in the same order: `activity_list` is not `list_activity`.
	if (toolNamesQuery && normalizeSearchText(toolName) === query) score += 20;
	return { score, matchedTerms, unmatchedTerms };
}

function isPlural(term: string): boolean {
	return term.length > 3 && term.endsWith("s") && !term.endsWith("ss");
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
