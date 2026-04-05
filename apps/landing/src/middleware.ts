import { defineMiddleware, sequence } from "astro:middleware";
import { env } from "cloudflare:workers";
import { createDbClient } from "@tedix/db/client";
import type { App } from "@tedix/db/queries/apps";
import { getAppByLandingHostname } from "@tedix/db/queries/apps";
import { getBlogPostBySlug } from "@tedix/db/queries";

// In-memory cache for hostname → app resolution (5 min TTL)
const hostnameCache = new Map<string, { app: App | null; expiry: number }>();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

/**
 * Resolve hostname to app context
 * Supports subdomain patterns and custom domains
 */
const hostnameResolver = defineMiddleware(async (context, next) => {
	const { pathname } = context.url;

	// Skip DB queries for static assets and API routes
	// Allow /_server-islands/ through so server:defer components get app context
	if (
		(pathname.startsWith("/_") && !pathname.startsWith("/_server-islands/")) ||
		pathname.startsWith("/api/") ||
		pathname.match(/\.(js|css|png|jpg|jpeg|gif|svg|woff|woff2|ttf|ico|webp)$/)
	) {
		return next();
	}

	// Priority: X-Original-Host > X-Forwarded-Host > Host
	const hostname = (
		context.request.headers.get("x-original-host") ??
		context.request.headers.get("x-forwarded-host") ??
		context.request.headers.get("host") ??
		context.url.hostname
	)
		.split(":")[0]
		.toLowerCase();

	// Get D1 binding
	const d1 = env.DB;
	if (!d1) {
		console.error("[Middleware] No DB binding available");
		return next();
	}

	// Check cache first
	const cached = hostnameCache.get(hostname);
	const now = Date.now();

	let app: App | null;

	if (cached && cached.expiry > now) {
		// Use cached app
		app = cached.app;
		console.log(`[Middleware] Cache hit: ${hostname} → ${app?.slug || "null"}`);
	} else {
		// Query D1 and cache result
		const db = createDbClient(d1);
		app = await getAppByLandingHostname(db, hostname);

		// Cache for 5 minutes
		hostnameCache.set(hostname, { app, expiry: now + CACHE_TTL });

		console.log(`[Middleware] DB query: ${hostname} → ${app?.slug || "null"}`);
	}

	// Store in locals for pages to access
	context.locals.app = app;
	context.locals.appSlug = app?.slug;
	context.locals.hostname = hostname;

	return next();
});

/**
 * Handle blog custom domain rewrites
 * Maps custom domains to app-scoped routes
 */
const blogRewriter = defineMiddleware(async (context, next) => {
	const { pathname } = context.url;
	const hostname = context.locals.hostname;
	const app = context.locals.app;

	// CMS subdomains and custom domains redirect / → /blog/
	// *.cms.tedix.dev is blog-only (no homepage), so always redirect root
	const isCmsSubdomain = hostname?.match(/\.cms\.(?:tedix\.dev|tedi\.club|tedi\.studio)$/);
	const isCustomDomain = hostname && !hostname.match(/(^|\.)(?:tedix\.dev|tedi\.club|tedi\.studio)$/);
	if (pathname === "/" && app && (isCmsSubdomain || isCustomDomain)) {
		return context.redirect("/blog/", 302);
	}

	// Only handle /blog routes for custom domains
	if (pathname.startsWith("/blog") && app) {
		const appSlug = app.slug;

		// Redirect /blog to /blog/ for proper relative link resolution
		// Without trailing slash, relative links like "./slug" resolve incorrectly
		if (pathname === "/blog") {
			console.log(`[Middleware] Redirecting /blog → /blog/`);
			return context.redirect("/blog/", 301);
		}

		const rewriteTarget = `/${appSlug}${pathname}${context.url.search}`;
		console.log(`[Middleware] Rewriting ${pathname} → ${rewriteTarget}`);

		// Rewrite /blog/* → /[app]/blog/* (preserves URL in browser)
		return context.rewrite(rewriteTarget);
	}

	return next();
});

/**
 * Markdown for Agents — serve markdown to AI crawlers on ANY page.
 *
 * When Accept header includes text/markdown:
 * - Blog posts: serve SOURCE markdown from D1 (best quality, preserves GEO structure)
 * - All other pages: render HTML via Astro, convert to markdown (strips nav/chrome)
 *
 * Self-implemented equivalent of Cloudflare's Markdown for Agents feature
 * (which requires Pro plan). Better for blog posts because we serve the
 * original markdown, not lossy HTML-to-markdown conversion.
 */
const markdownForAgents = defineMiddleware(async (context, next) => {
	const accept = context.request.headers.get("accept") || "";
	if (!accept.includes("text/markdown")) return next();

	const { pathname } = context.url;

	// Skip static assets and API routes
	if (
		pathname.startsWith("/_") ||
		pathname.startsWith("/api/") ||
		pathname.match(/\.(js|css|png|jpg|jpeg|gif|svg|woff|woff2|ttf|ico|webp|xml)$/)
	) {
		return next();
	}

	const app = context.locals.app;

	// --- Blog posts: serve source markdown from D1 ---
	const blogPostMatch = pathname.match(/^\/blog\/([a-z0-9][a-z0-9-]+)$/);
	if (blogPostMatch && app) {
		const postSlug = blogPostMatch[1];
		const d1 = env.DB;
		if (d1) {
			const db = createDbClient(d1);
			const post = await getBlogPostBySlug(db, app.id, postSlug!);
			if (post && post.status === "published") {
				const tokenEstimate = Math.ceil(post.content.length / 4);
				const frontmatter = [
					"---",
					`title: ${post.title}`,
					post.metaDescription
						? `description: ${post.metaDescription}`
						: post.excerpt
							? `description: ${post.excerpt}`
							: null,
					post.ogImage ? `image: ${post.ogImage}` : null,
					post.authorName ? `author: ${post.authorName}` : null,
					post.publishedAt ? `published: ${post.publishedAt}` : null,
					post.updatedAt ? `modified: ${post.updatedAt}` : null,
					"---",
					"",
				]
					.filter(Boolean)
					.join("\n");

				return new Response(frontmatter + post.content, {
					headers: {
						"Content-Type": "text/markdown; charset=utf-8",
						"X-Markdown-Tokens": String(tokenEstimate),
						"Content-Signal": "ai-train=no, search=yes, ai-input=yes",
						"Vary": "Accept",
					},
				});
			}
		}
	}

	// --- All other pages: render HTML, convert to markdown ---
	const response = await next();

	const contentType = response.headers.get("content-type") || "";
	if (!contentType.includes("text/html")) return response;

	const html = await response.text();
	const markdown = htmlToMarkdown(html, context.url.href);
	const tokenEstimate = Math.ceil(markdown.length / 4);

	return new Response(markdown, {
		headers: {
			"Content-Type": "text/markdown; charset=utf-8",
			"X-Markdown-Tokens": String(tokenEstimate),
			"Content-Signal": "ai-train=no, search=yes, ai-input=yes",
			"Vary": "Accept",
		},
	});
});

/**
 * Lightweight HTML-to-markdown converter.
 * Strips navigation, scripts, styles, and converts semantic HTML to markdown.
 * No external dependencies — regex-based, optimized for Astro SSR output.
 */
function htmlToMarkdown(html: string, sourceUrl: string): string {
	// Extract <title> for frontmatter
	const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
	const title = titleMatch?.[1]?.replace(/\s*[|–-]\s*.*$/, "").trim() || "";

	// Extract meta description
	const descMatch = html.match(
		/<meta\s+(?:name="description"\s+content="([^"]*?)"|content="([^"]*?)"\s+name="description")/i,
	);
	const description = descMatch?.[1] || descMatch?.[2] || "";

	// Extract main content (prefer <main>, fall back to <body>)
	const mainMatch = html.match(/<main[^>]*>([\s\S]*?)<\/main>/i);
	const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
	let content = mainMatch?.[1] || bodyMatch?.[1] || html;

	// Remove elements that aren't content
	content = content
		.replace(/<script[\s\S]*?<\/script>/gi, "")
		.replace(/<style[\s\S]*?<\/style>/gi, "")
		.replace(/<nav[\s\S]*?<\/nav>/gi, "")
		.replace(/<header[\s\S]*?<\/header>/gi, "")
		.replace(/<footer[\s\S]*?<\/footer>/gi, "")
		.replace(/<svg[\s\S]*?<\/svg>/gi, "")
		.replace(/<!--[\s\S]*?-->/g, "");

	// Convert HTML to markdown
	let md = content
		// Headings
		.replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, "\n# $1\n")
		.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, "\n## $1\n")
		.replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, "\n### $1\n")
		.replace(/<h4[^>]*>([\s\S]*?)<\/h4>/gi, "\n#### $1\n")
		.replace(/<h5[^>]*>([\s\S]*?)<\/h5>/gi, "\n##### $1\n")
		.replace(/<h6[^>]*>([\s\S]*?)<\/h6>/gi, "\n###### $1\n")
		// Links
		.replace(/<a[^>]+href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, "[$2]($1)")
		// Images
		.replace(/<img[^>]+src="([^"]*)"[^>]*alt="([^"]*)"[^>]*\/?>/gi, "![$2]($1)")
		.replace(/<img[^>]+alt="([^"]*)"[^>]*src="([^"]*)"[^>]*\/?>/gi, "![$1]($2)")
		// Bold / italic
		.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, "**$2**")
		.replace(/<(em|i)[^>]*>([\s\S]*?)<\/\1>/gi, "_$2_")
		// Code
		.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, "`$1`")
		.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, "\n```\n$1\n```\n")
		// Lists
		.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, "- $1\n")
		.replace(/<\/?[uo]l[^>]*>/gi, "\n")
		// Paragraphs and breaks
		.replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, "\n$1\n")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<hr\s*\/?>/gi, "\n---\n")
		// Blockquotes
		.replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, inner) =>
			inner
				.trim()
				.split("\n")
				.map((line: string) => `> ${line.trim()}`)
				.join("\n"),
		)
		// Strip remaining HTML tags
		.replace(/<[^>]+>/g, "")
		// Decode common HTML entities
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&nbsp;/g, " ")
		// Clean up whitespace
		.replace(/\n{3,}/g, "\n\n")
		.trim();

	// Build frontmatter
	const frontmatter = [
		"---",
		title ? `title: ${title}` : null,
		description ? `description: ${description}` : null,
		`source: ${sourceUrl}`,
		"---",
		"",
	]
		.filter(Boolean)
		.join("\n");

	return frontmatter + md;
}

export const onRequest = sequence(hostnameResolver, markdownForAgents, blogRewriter);
