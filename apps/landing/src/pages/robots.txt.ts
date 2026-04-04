import type { APIRoute } from "astro";

/**
 * Custom robots.txt optimized for GEO/AEO visibility.
 *
 * Allows AI crawlers that drive citation and discovery (ChatGPT, Claude, Perplexity,
 * Google AI Overviews). Blocks training-only scrapers that extract content without
 * attribution. Also allows Cloudflare's AI Search crawler for our own indexing.
 *
 * @see docs/GEO.md — AI crawler access requirements
 */
const getRobotsTxt = (sitemapURL: URL) =>
	`
# GEO/AEO: Allow AI agents that cite and discover content
User-agent: GPTBot
Allow: /

User-agent: OAI-SearchBot
Allow: /

User-agent: ChatGPT-User
Allow: /

User-agent: ClaudeBot
Allow: /

User-agent: PerplexityBot
Allow: /

User-agent: Google-Extended
Allow: /

User-agent: GoogleOther
Allow: /

# Cloudflare AI Search crawler (our own indexing)
User-agent: Cloudflare-AI-Search
Allow: /

User-agent: CloudflareBrowserRenderingCrawler
Allow: /

# Block training-only scrapers (no citation/attribution)
User-agent: Bytespider
Disallow: /

User-agent: CCBot
Disallow: /

User-agent: meta-externalagent
Disallow: /

User-agent: Amazonbot
Disallow: /

# Default: allow all other crawlers
User-agent: *
Allow: /

Sitemap: ${sitemapURL.href}
`.trim();

export const GET: APIRoute = ({ site }) => {
	const sitemapURL = new URL("sitemap-index.xml", site);
	return new Response(getRobotsTxt(sitemapURL), {
		headers: { "Content-Type": "text/plain; charset=utf-8" },
	});
};
