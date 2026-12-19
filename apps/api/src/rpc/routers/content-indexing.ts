import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { DbClient } from "@tedix/db/client";
import type { ContentSource } from "@tedix/db/schema/content-sources";
import {
	type ContentIndexEnv,
	indexContentDocument,
} from "../../integrations/ai-search/content-index";
import { scrapeMarkdownPage } from "../../integrations/browser-run/client";
import {
	CONTENT_XML_TIMEOUT_MS,
	ContentXmlTooLargeError,
	fetchContentSourceXml,
} from "../../lib/content-source-fetch";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";

interface ScrapedBlogPost {
	url: string;
	markdown: string;
	metadata: {
		title?: string;
		ogTitle?: string;
		description?: string;
		ogDescription?: string;
		ogImage?: string;
		publishedTime?: string;
		"article:published_time"?: string;
		author?: string;
		tags?: string[];
	};
}

export async function scrapePage(
	browserBinding: unknown | undefined,
	url: string,
): Promise<ScrapedBlogPost | null> {
	const page = await scrapeMarkdownPage(browserBinding, url, {
		timeoutMs: 30_000,
	});
	if (!page) return null;
	return {
		url: page.finalUrl ?? url,
		markdown: page.markdown,
		metadata: page.metadata as ScrapedBlogPost["metadata"],
	};
}

interface SitemapUrl {
	loc: string;
	lastmod?: string;
}

async function parseSitemapXml(
	sitemapUrl: string,
	signal: AbortSignal,
): Promise<SitemapUrl[]> {
	const {
		xml: xmlText,
		status,
		statusText,
	} = await fetchContentSourceXml(
		sitemapUrl,
		signal,
		"application/xml, text/xml, */*",
	);

	if (xmlText === null) {
		throw baseErrorConstructors.BAD_GATEWAY({
			message: `Failed to fetch sitemap: ${status} ${statusText}`,
		});
	}

	const urls: SitemapUrl[] = [];

	if (xmlText.includes("<sitemapindex")) {
		const sitemapLocs = extractXmlElements(xmlText, "sitemap", "loc");
		for (const nestedUrl of sitemapLocs) {
			try {
				const nestedUrls = await parseSitemapXml(nestedUrl, signal);
				urls.push(...nestedUrls);
			} catch (error) {
				if (signal.aborted || error instanceof ContentXmlTooLargeError) {
					throw error;
				}
				console.warn(`[Sitemap] Failed to fetch nested sitemap ${nestedUrl}`, {
					exception: safeExceptionTopology(error),
				});
			}
		}
	} else {
		const urlRegex = /<url[^>]*>([\s\S]*?)<\/url>/gi;
		const locRegex = /<loc>([^<]+)<\/loc>/i;

		let match = urlRegex.exec(xmlText);
		while (match !== null) {
			const content = match[1] ?? "";
			const locMatch = locRegex.exec(content);
			if (locMatch?.[1]) {
				urls.push({ loc: locMatch[1].trim() });
			}
			match = urlRegex.exec(xmlText);
		}
	}

	return urls;
}

function extractXmlElements(
	xml: string,
	parentTag: string,
	childTag: string,
): string[] {
	const results: string[] = [];
	const parentRegex = new RegExp(
		`<${parentTag}[^>]*>([\\s\\S]*?)<\\/${parentTag}>`,
		"gi",
	);
	const childRegex = new RegExp(`<${childTag}>([^<]+)<\\/${childTag}>`, "i");

	let match = parentRegex.exec(xml);
	while (match !== null) {
		const content = match[1] ?? "";
		const childMatch = childRegex.exec(content);
		if (childMatch?.[1]) {
			results.push(childMatch[1].trim());
		}
		match = parentRegex.exec(xml);
	}

	return results;
}

export async function indexScrapedPage(
	db: DbClient,
	env: ContentIndexEnv,
	appId: string,
	appSlug: string,
	appVisibility: "public" | "private" | "disabled",
	sourceId: string | null,
	page: ScrapedBlogPost,
	category: string,
): Promise<{ id: string; objectKey: string }> {
	const title =
		page.markdown
			.match(/^#\s+(.+)$/m)?.[1]
			?.replace(/\*\*/g, "")
			.replace(/\*/g, "")
			.replace(/_/g, "")
			.trim() ||
		page.metadata.title ||
		"Untitled";

	return indexContentDocument(db, env, {
		appId,
		appSlug,
		sourceId,
		canonicalUrl: page.url,
		title,
		contentType: category,
		visibility: appVisibility,
		markdown: page.markdown,
	});
}

/**
 * Sync a content source by crawling its URL(s) and writing to R2.
 * AI Search auto-indexes from the content-cms R2 bucket.
 */
export async function syncContentSource(
	browserBinding: unknown | undefined,
	db: DbClient,
	env: ContentIndexEnv,
	appId: string,
	appSlug: string,
	appVisibility: "public" | "private" | "disabled",
	source: ContentSource,
): Promise<{
	success: boolean;
	discovered?: number;
	ingested?: number;
	error?: string;
}> {
	const config = (source.config ?? {}) as Record<string, unknown>;

	const category = source.sourceType === "rss" ? "news" : "docs";

	try {
		// Discover URLs based on source type
		let urls: string[];
		switch (source.sourceType) {
			case "webpage":
			case "manual":
				urls = [source.sourceUrl];
				break;
			case "sitemap": {
				let sitemapUrl = source.sourceUrl;
				if (!sitemapUrl.endsWith(".xml")) {
					sitemapUrl = sitemapUrl.replace(/\/?$/, "/sitemap.xml");
				}
				const signal = AbortSignal.timeout(CONTENT_XML_TIMEOUT_MS);
				const sitemapUrls = await parseSitemapXml(sitemapUrl, signal);
				urls = applyUrlFilters(
					sitemapUrls.map((u) => u.loc),
					config,
				);
				break;
			}
			case "rss": {
				const { xml, status } = await fetchContentSourceXml(source.sourceUrl);
				if (xml === null) {
					return {
						success: false,
						error: `RSS fetch failed: ${status}`,
					};
				}
				const rssUrls: string[] = [];
				const itemRegex = /<item[^>]*>([\s\S]*?)<\/item>/gi;
				const linkRegex = /<link>([^<]+)<\/link>/i;
				let match: RegExpExecArray | null;
				while ((match = itemRegex.exec(xml)) !== null) {
					const content = match[1] ?? "";
					const linkMatch = linkRegex.exec(content);
					if (linkMatch?.[1]) rssUrls.push(linkMatch[1].trim());
				}
				if (rssUrls.length === 0) {
					const entryRegex = /<entry[^>]*>([\s\S]*?)<\/entry>/gi;
					const atomLinkRegex = /<link[^>]+href="([^"]+)"/i;
					while ((match = entryRegex.exec(xml)) !== null) {
						const content = match[1] ?? "";
						const linkMatch = atomLinkRegex.exec(content);
						if (linkMatch?.[1]) rssUrls.push(linkMatch[1].trim());
					}
				}
				urls = applyUrlFilters(rssUrls, config);
				break;
			}
			default:
				return {
					success: false,
					error: `Source type "${source.sourceType}" not supported`,
				};
		}

		// Scrape each URL and write to R2
		let ingested = 0;
		for (const url of urls) {
			const page = await scrapePage(browserBinding, url);
			if (page) {
				await indexScrapedPage(
					db,
					env,
					appId,
					appSlug,
					appVisibility,
					source.id,
					page,
					category,
				);
				ingested++;
			}
			await new Promise((resolve) => setTimeout(resolve, 500));
		}

		return { success: true, discovered: urls.length, ingested };
	} catch (error) {
		return {
			success: false,
			error: error instanceof Error ? error.message : "Unknown error",
		};
	}
}

function applyUrlFilters(
	urls: string[],
	config: Record<string, unknown>,
): string[] {
	let filtered = urls;

	const includePaths = config.includePaths as string[] | undefined;
	if (includePaths?.length) {
		filtered = filtered.filter((url) => {
			try {
				const path = new URL(url).pathname;
				return includePaths.some((p) => path.includes(p));
			} catch {
				return false;
			}
		});
	}

	const excludePaths = config.excludePaths as string[] | undefined;
	if (excludePaths?.length) {
		filtered = filtered.filter((url) => {
			try {
				const path = new URL(url).pathname;
				return !excludePaths.some((p) => path.includes(p));
			} catch {
				return true;
			}
		});
	}

	const maxItems = (config.maxItems as number) ?? 100;
	return filtered.slice(0, maxItems);
}
