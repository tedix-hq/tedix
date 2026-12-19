import { extractLinks } from "../integrations/browser-run/client";
import { fetchContentSource } from "../lib/content-source-fetch";

export async function discoverContentUrls(
	browser: CloudflareEnv["BROWSER"],
	{
		sourceType,
		sourceUrl,
		config,
	}: {
		sourceType: string;
		sourceUrl: string;
		config: Record<string, unknown> | null;
	},
): Promise<string[]> {
	switch (sourceType) {
		case "webpage":
		case "manual":
		case "pdf":
			return [sourceUrl];

		case "sitemap": {
			const sitemapUrl = sourceUrl.endsWith(".xml")
				? sourceUrl
				: sourceUrl.replace(/\/?$/, "/sitemap.xml");
			return applyUrlFilters(await parseSitemap(sitemapUrl), config);
		}

		case "rss":
			return applyUrlFilters(await parseRssFeed(sourceUrl), config);

		case "website": {
			const mappedLinks = await extractLinks(browser, sourceUrl, {
				limit: (config?.maxItems as number | undefined) ?? 200,
				timeoutMs: 30_000,
			});
			return applyUrlFilters(mappedLinks.links, config);
		}

		default:
			throw new Error(`Unknown source type: ${sourceType}`);
	}
}

/**
 * Parse a sitemap XML and extract URLs
 */
async function parseSitemap(sitemapUrl: string): Promise<string[]> {
	const response = await fetchContentSource(sitemapUrl, {
		headers: { "User-Agent": "Tedix-Content-Bot/1.0" },
	});
	if (!response.ok) return [];

	const xml = await response.text();
	const urls: string[] = [];
	const locRegex = /<loc>([^<]+)<\/loc>/gi;
	let match = locRegex.exec(xml);
	while (match !== null) {
		if (match[1]) urls.push(match[1].trim());
		match = locRegex.exec(xml);
	}

	// If it's a sitemap index, recursively fetch nested sitemaps
	if (xml.includes("<sitemapindex")) {
		const nestedUrls: string[] = [];
		for (const url of urls) {
			if (url.endsWith(".xml")) {
				const nested = await parseSitemap(url);
				nestedUrls.push(...nested);
			}
		}
		return nestedUrls;
	}

	return urls;
}

/**
 * Parse an RSS feed and extract article URLs
 */
async function parseRssFeed(feedUrl: string): Promise<string[]> {
	const response = await fetchContentSource(feedUrl, {
		headers: { "User-Agent": "Tedix-Content-Bot/1.0" },
	});
	if (!response.ok) return [];

	const xml = await response.text();
	const urls: string[] = [];

	// RSS 2.0: <link>url</link> inside <item>
	const itemRegex = /<item[^>]*>([\s\S]*?)<\/item>/gi;
	const linkRegex = /<link>([^<]+)<\/link>/i;
	let match = itemRegex.exec(xml);
	while (match !== null) {
		const content = match[1] ?? "";
		const linkMatch = linkRegex.exec(content);
		if (linkMatch?.[1]) urls.push(linkMatch[1].trim());
		match = itemRegex.exec(xml);
	}

	// Atom: <entry><link href="url"/></entry>
	if (urls.length === 0) {
		const entryRegex = /<entry[^>]*>([\s\S]*?)<\/entry>/gi;
		const atomLinkRegex = /<link[^>]+href="([^"]+)"/i;
		match = entryRegex.exec(xml);
		while (match !== null) {
			const content = match[1] ?? "";
			const linkMatch = atomLinkRegex.exec(content);
			if (linkMatch?.[1]) urls.push(linkMatch[1].trim());
			match = entryRegex.exec(xml);
		}
	}

	return urls;
}

/**
 * Apply URL filters from source config (includePaths, excludePaths, maxItems)
 */
function applyUrlFilters(
	urls: string[],
	config: Record<string, unknown> | null,
): string[] {
	if (!config) return urls.slice(0, 100);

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
