import { defineMiddleware, sequence } from "astro:middleware";
import { env } from "cloudflare:workers";

/**
 * Add Content-Signal HTTP header to all HTML responses.
 *
 * Complements the <meta name="content-signal"> tag for AI crawlers that
 * inspect HTTP headers before parsing the HTML body.
 *
 * @see docs/GEO.md — Content Signals framework (web4agents.org)
 */
const contentSignalHeader = defineMiddleware(async (_context, next) => {
	const response = await next();
	const contentType = response.headers.get("content-type") || "";
	if (
		contentType.includes("text/html") ||
		contentType.includes("text/markdown") ||
		contentType.includes("application/xml")
	) {
		if (!response.headers.has("Content-Signal")) {
			response.headers.set(
				"Content-Signal",
				"ai-train=no, search=yes, ai-input=yes",
			);
		}
	}
	return response;
});

const legacyBlogRedirect = defineMiddleware((context, next) => {
	const { pathname, search } = context.url;
	if (pathname !== "/blog" && !pathname.startsWith("/blog/")) {
		return next();
	}

	const slug = pathname.replace(/^\/blog\/?/, "").replace(/\/$/, "");
	if (slug === "archive") {
		const archiveTarget = new URL("/posts/", "https://blog.tedix.dev");
		archiveTarget.search = search;
		return Response.redirect(archiveTarget, 301);
	}

	const target = new URL(
		slug ? `/posts/${slug}/` : "/",
		"https://blog.tedix.dev",
	);
	target.search = search;

	return Response.redirect(target, 301);
});

const euroLabsRedirect = defineMiddleware((context, next) => {
	const { pathname, search } = context.url;
	if (pathname !== "/EuroLabs" && pathname !== "/eurolabs" && pathname !== "/eurolabs/") {
		return next();
	}

	const target = new URL("/EuroLabs/", context.url);
	target.search = search;
	return Response.redirect(target, 301);
});

/**
 * PromptWatch Crawler Logs — stream HTTP request metadata to PromptWatch
 * for AI/search crawler visit tracking.
 * @see https://promptwatch.com/docs/crawler-logs/cloudflare-workers
 */
const PROMPTWATCH_LOG_ENDPOINT = "https://logs.promptwatch.com/event";
const PROMPTWATCH_CRAWLER_UA =
	/(GPTBot|OAI-SearchBot|ChatGPT-User|ClaudeBot|Claude-User|PerplexityBot|Perplexity-User|Google-Extended|GoogleOther|Googlebot|Bingbot|BingPreview|Applebot|Cloudflare-AI-Search|CloudflareBrowserRenderingCrawler|DuckDuckBot)/i;

const crawlerLog = defineMiddleware(async (context, next) => {
	const apiKey = env.PROMPTWATCH_API_KEY;
	if (!apiKey) return next();

	const userAgent = context.request.headers.get("User-Agent");
	if (!userAgent || !PROMPTWATCH_CRAWLER_UA.test(userAgent)) {
		return next();
	}

	const { pathname, search } = context.url;

	const response = await next();

	const contentType =
		response.headers.get("content-type")?.split(";")[0] ?? null;
	const queryString = search.length > 1 ? search.slice(1) : null;

	const log = {
		timestamp: new Date().toISOString(),
		status_code: response.status,
		request_method: context.request.method,
		request_path: pathname,
		query_string: queryString,
		content_type: contentType,
		client_ip: context.request.headers.get("CF-Connecting-IP") ?? null,
		hostname: context.request.headers.get("Host") ?? null,
		user_agent: userAgent,
		referrer: context.request.headers.get("Referer") ?? null,
	};

	context.locals.cfContext?.waitUntil(
		fetch(PROMPTWATCH_LOG_ENDPOINT, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-API-Key": apiKey,
			},
			body: JSON.stringify(log),
		}).catch(() => {}),
	);

	return response;
});

export const onRequest = sequence(
	crawlerLog,
	legacyBlogRedirect,
	euroLabsRedirect,
	contentSignalHeader,
);
