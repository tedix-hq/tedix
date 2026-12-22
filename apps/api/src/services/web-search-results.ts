import {
	WEB_SEARCH_MAX_DESCRIPTION_CHARS,
	WEB_SEARCH_MAX_RESULTS,
	WEB_SEARCH_MAX_TITLE_CHARS,
	WEB_SEARCH_MAX_URL_CHARS,
	type WebSearchResult,
} from "@tedix/api-contract/schemas/web-search";

/** Collapse whitespace and control characters, then cap the length. */
function plainText(value: unknown, max: number): string | null {
	if (typeof value !== "string") return null;
	const text = value.replace(/[\p{Cc}\s]+/gu, " ").trim();
	if (!text) return null;
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function httpUrl(value: unknown): string | null {
	if (typeof value !== "string" || value.length > WEB_SEARCH_MAX_URL_CHARS)
		return null;
	try {
		const url = new URL(value);
		if (url.protocol !== "https:" && url.protocol !== "http:") return null;
		if (url.username || url.password) return null;
		return url.toString();
	} catch {
		return null;
	}
}

/**
 * A numbered markdown link labelled by host. The provider-written title stays
 * in the untrusted result body, so a citation carries no third-party prose.
 */
export function citationLink(result: WebSearchResult, index: number): string {
	const host = new URL(result.url).hostname;
	const href = result.url.replace(/\(/g, "%28").replace(/\)/g, "%29");
	return `[${index + 1}. ${host}](${href})`;
}

/** Bounded, validated results from an untrusted provider payload. */
export function normalizeWebSearchItems(
	payload: unknown,
	limit: number,
): { results: WebSearchResult[]; truncated: boolean } {
	const items =
		payload && typeof payload === "object" && "items" in payload
			? (payload as { items: unknown }).items
			: null;
	if (!Array.isArray(items)) return { results: [], truncated: false };
	const cap = Math.min(limit, WEB_SEARCH_MAX_RESULTS);
	const results: WebSearchResult[] = [];
	const seen = new Set<string>();
	for (const item of items) {
		if (results.length >= cap) break;
		if (!item || typeof item !== "object") continue;
		const raw = item as Record<string, unknown>;
		const url = httpUrl(raw.url);
		if (!url || seen.has(url)) continue;
		seen.add(url);
		results.push({
			title: plainText(raw.title, WEB_SEARCH_MAX_TITLE_CHARS) ?? url,
			url,
			description: plainText(raw.description, WEB_SEARCH_MAX_DESCRIPTION_CHARS),
			lastModified: plainText(raw.lastModifiedDate, 40),
		});
	}
	return { results, truncated: items.length > results.length };
}
