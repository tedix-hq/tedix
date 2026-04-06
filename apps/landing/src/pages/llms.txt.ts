/**
 * /llms.txt — LLM-friendly site overview
 *
 * Standardized file that gives LLMs a curated overview of the site.
 * Unlike robots.txt (which controls access), llms.txt helps LLMs
 * understand what the site offers and where to find key content.
 *
 * Sites with llms.txt see 25% higher citation rates in AI responses
 * compared to sites without (Ahrefs 2026).
 *
 * @see https://llmstxt.org/ — Specification
 * @see docs/GEO.md — GEO/AEO strategy
 */
import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { createDbClient } from "@tedix/db/client";
import { listBlogPosts } from "@tedix/db/queries";

export const GET: APIRoute = async ({ locals }) => {
	const app = locals.app;
	const d1 = env.DB;

	// Build the llms.txt content
	const lines: string[] = [];

	if (app) {
		lines.push(`# ${app.name}`);
		lines.push("");
		lines.push(`> ${app.description || `${app.name} — AI-powered MCP application on the Tedix platform.`}`);
	} else {
		lines.push("# Tedix");
		lines.push("");
		lines.push("> Tedix is a platform for autonomous digital workers (tedis) that build AI-powered apps, create content, and operate infrastructure end-to-end.");
	}

	lines.push("");
	lines.push("Tedix enables businesses to deploy AI-native experiences across ChatGPT, Claude, and other AI platforms. Each customer gets a tedi — an autonomous AI worker that learns the business, generates AEO-optimized content, and operates MCP apps.");
	lines.push("");

	// Blog posts section
	if (app && d1) {
		const db = createDbClient(d1);
		const posts = await listBlogPosts(db, app.id, { status: "published", limit: 20 });

		if (posts.length > 0) {
			lines.push("## Blog");
			lines.push("");
			const blogOrigin = app.slug === "tedix" ? "https://tedix.dev" : `https://${app.slug}.cms.tedix.dev`;
			for (const post of posts) {
				const excerpt = post.excerpt ? `: ${post.excerpt.slice(0, 120)}` : "";
				lines.push(`- [${post.title}](${blogOrigin}/blog/${post.slug})${excerpt}`);
			}
			lines.push("");
		}
	}

	// Platform links
	lines.push("## Platform");
	lines.push("");
	lines.push("- [Tedix Homepage](https://tedix.dev): AI That Learns Your Business");
	lines.push("- [AI App Directory](https://tedix.dev/apps): Browse AI apps across ChatGPT, Claude, and more");
	lines.push("- [Contact](https://tedix.dev/contact): Get in touch");
	lines.push("");

	// MCP section
	lines.push("## MCP Apps");
	lines.push("");
	lines.push("- [Tedix MCP Server](https://tedix.mcp.tedix.dev): Platform administration and management tools");
	lines.push("- Each customer app has its own MCP server at {slug}.mcp.tedix.dev with domain-specific tools");

	return new Response(lines.join("\n"), {
		headers: {
			"Content-Type": "text/markdown; charset=utf-8",
			"Cache-Control": "public, max-age=3600",
		},
	});
};
