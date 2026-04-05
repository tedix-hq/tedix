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
 * Markdown for Agents — serve raw markdown to AI crawlers.
 * When Accept header includes text/markdown, return the post's markdown
 * content with YAML frontmatter instead of rendered HTML.
 * ~80% token reduction for AI agents parsing our content.
 *
 * Self-implemented equivalent of Cloudflare's Markdown for Agents feature
 * (which requires Pro plan). Better for us because we serve the source
 * markdown from D1 — cleaner than HTML-to-markdown conversion.
 */
const markdownForAgents = defineMiddleware(async (context, next) => {
	const accept = context.request.headers.get("accept") || "";
	if (!accept.includes("text/markdown")) return next();

	const { pathname } = context.url;
	const app = context.locals.app;

	// Only handle individual blog post URLs: /blog/{slug}
	const blogPostMatch = pathname.match(/^\/blog\/([a-z0-9][a-z0-9-]+)$/);
	if (!blogPostMatch || !app) return next();

	const postSlug = blogPostMatch[1];
	const d1 = env.DB;
	if (!d1) return next();

	const db = createDbClient(d1);
	const post = await getBlogPostBySlug(db, app.id, postSlug!);
	if (!post || post.status !== "published") return next();

	const tokenEstimate = Math.ceil(post.content.length / 4);
	const frontmatter = [
		"---",
		`title: ${post.title}`,
		post.metaDescription ? `description: ${post.metaDescription}` : (post.excerpt ? `description: ${post.excerpt}` : null),
		post.ogImage ? `image: ${post.ogImage}` : null,
		post.authorName ? `author: ${post.authorName}` : null,
		post.publishedAt ? `published: ${post.publishedAt}` : null,
		post.updatedAt ? `modified: ${post.updatedAt}` : null,
		"---",
		"",
	].filter(Boolean).join("\n");

	return new Response(frontmatter + post.content, {
		headers: {
			"Content-Type": "text/markdown; charset=utf-8",
			"X-Markdown-Tokens": String(tokenEstimate),
			"Content-Signal": "ai-train=no, search=yes, ai-input=yes",
			"Vary": "Accept",
		},
	});
});

export const onRequest = sequence(hostnameResolver, markdownForAgents, blogRewriter);
