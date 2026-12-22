import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	assertAllowedPublicUrl,
	fetchTenantResource,
	publicUrlFor,
} from "./webmcp-public-fetch";
import {
	READ_PAGE_MAX_CHARS,
	READ_PAGE_PATH_MAX_CHARS,
	SEARCH_QUERY_MAX_CHARS,
	type WebMcpOrgInfo,
} from "./webmcp-tool-packs";

const WEBMCP_SEARCH_MAX_BYTES = 256 * 1024;
const WEBMCP_PAGE_MAX_BYTES = 512 * 1024;

export async function searchSite(
	org: WebMcpOrgInfo,
	query: string,
	options: { collections?: string[]; locale?: string; limit: number },
) {
	const trimmed = query.trim();
	if (!trimmed || trimmed.length > SEARCH_QUERY_MAX_CHARS)
		throw new Error(
			`query must contain 1-${SEARCH_QUERY_MAX_CHARS} characters`,
		);
	const searchUrl = publicUrlFor(org, "/_tedix/search.json");
	if (!searchUrl) throw new Error("This site has no public URL configured");
	searchUrl.search = new URLSearchParams({
		q: trimmed,
		...(options.limit !== 10 ? { limit: String(options.limit) } : {}),
		...(options.collections?.length
			? { collections: options.collections.join(",") }
			: {}),
		...(options.locale ? { locale: options.locale } : {}),
	}).toString();
	const { body } = await fetchTenantResource(
		org,
		searchUrl,
		WEBMCP_SEARCH_MAX_BYTES,
	);
	const payload: unknown = JSON.parse(body);
	if (
		!isRecord(payload) ||
		!isRecord(payload.data) ||
		!Array.isArray(payload.data.items)
	)
		throw new Error("Invalid native search response");
	const matches = payload.data.items
		.slice(0, options.limit)
		.flatMap((item: unknown) => {
			if (
				!isRecord(item) ||
				typeof item.collection !== "string" ||
				typeof item.id !== "string"
			)
				return [];
			if (typeof item.url !== "string" || typeof item.title !== "string")
				return [];
			try {
				const url = new URL(item.url);
				assertAllowedPublicUrl(org, url);
				// Native snippets contain escaped source text and literal highlight marks.
				// Match EmDash WebMcpSearch's plain-text excerpt conversion.
				const excerpt =
					typeof item.snippet === "string"
						? item.snippet
								.replace(/<\/?mark>/g, "")
								.replaceAll("&lt;", "<")
								.replaceAll("&gt;", ">")
								.replaceAll("&quot;", '\"')
								.replaceAll("&#39;", "'")
								.replaceAll("&amp;", "&")
						: undefined;
				return [
					{
						url: url.toString(),
						title: item.title,
						...(excerpt ? { excerpt } : {}),
					},
				];
			} catch {
				throw new Error(
					"Native search URL is outside this tenant's public site or mount.",
				);
			}
		});
	const text = matches.length
		? matches
				.map(
					(match) =>
						`${match.title} — ${match.url}${match.excerpt ? `\n${match.excerpt}` : ""}`,
				)
				.join("\n")
		: `No pages matched "${trimmed}".`;
	return {
		content: [{ type: "text" as const, text }],
		structuredContent: { results: matches },
	};
}

async function extractReadablePage(
	response: Response,
): Promise<{ title: string; text: string }> {
	let title = "";
	const chunks: string[] = [];
	let totalLen = 0;
	let skipDepth = 0;
	const skipTag = {
		element(element: Element) {
			skipDepth++;
			element.onEndTag(() => {
				skipDepth = Math.max(0, skipDepth - 1);
			});
		},
	};
	const rewriter = new HTMLRewriter()
		.on("title", {
			text(chunk) {
				title += chunk.text;
			},
		})
		.on("script", skipTag)
		.on("style", skipTag)
		.on("noscript", skipTag)
		.on("body *", {
			text(chunk) {
				if (skipDepth > 0 || totalLen >= READ_PAGE_MAX_CHARS) return;
				const piece = chunk.text.replace(/\s+/g, " ");
				if (piece.trim()) {
					chunks.push(piece);
					totalLen += piece.length;
				}
			},
		});
	await rewriter.transform(response).arrayBuffer();
	return {
		title: title.trim(),
		text: chunks
			.join(" ")
			.replace(/\s{2,}/g, " ")
			.trim()
			.slice(0, READ_PAGE_MAX_CHARS),
	};
}

export async function readPage(org: WebMcpOrgInfo, path: string) {
	const trimmed = path.trim();
	if (!trimmed || trimmed.length > READ_PAGE_PATH_MAX_CHARS)
		throw new Error(
			`path must contain 1-${READ_PAGE_PATH_MAX_CHARS} characters`,
		);
	let target: URL;
	try {
		target = /^https?:\/\//i.test(trimmed)
			? new URL(trimmed)
			: publicUrlFor(org, trimmed)!;
		assertAllowedPublicUrl(org, target);
	} catch {
		throw new Error(
			"path must be a URL on this tenant's public site and path prefix",
		);
	}
	const { response, body, finalUrl } = await fetchTenantResource(
		org,
		target,
		WEBMCP_PAGE_MAX_BYTES,
	);
	const contentType = response.headers.get("content-type") ?? "";
	if (!contentType.toLowerCase().includes("html"))
		throw new Error("Page is not HTML");
	const { title, text } = await extractReadablePage(
		new Response(body, { headers: response.headers }),
	);
	return {
		content: [
			{
				type: "text" as const,
				text: `${title || finalUrl.toString()}\n\n${text}`,
			},
		],
		structuredContent: { url: finalUrl.toString(), title, text },
	};
}
