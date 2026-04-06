/**
 * /.well-known/ai-agent.json — AI Agent Discovery File
 *
 * Declares the platform's MCP capabilities to AI agents.
 * Allows AI assistants to discover and interact with Tedix MCP servers.
 *
 * @see https://cremyx.app/blog/llms-txt-ai-agent-json-technical-guide-2026
 */
import type { APIRoute } from "astro";

export const GET: APIRoute = async ({ locals }) => {
	const app = locals.app;

	const manifest = {
		name: app?.name || "Tedix",
		description: app?.description || "Platform for autonomous digital workers (tedis) that build AI-powered MCP apps.",
		schema_version: "1.0",
		api_endpoints: [
			{
				name: "MCP Server",
				description: app
					? `MCP tools for ${app.name} — AI-powered actions and data access.`
					: "Tedix platform administration and management MCP tools.",
				base_url: app
					? `https://${app.slug}.mcp.tedix.dev`
					: "https://tedix.mcp.tedix.dev",
				protocol: "mcp",
				transport: "streamable-http",
			},
			{
				name: "REST API",
				description: "Tedix platform API — app management, content, analytics.",
				base_url: "https://api.tedix.dev/v1",
				openapi_spec: "https://api.tedix.dev/openapi.json",
			},
		],
		discovery_urls: [
			app ? `https://${app.slug === "tedix" ? "tedix.dev" : `${app.slug}.cms.tedix.dev`}/llms.txt` : "https://tedix.dev/llms.txt",
			"https://tedix.dev/apps",
		],
		privacy_policy: "https://tedix.dev/privacy",
		terms_of_service: "https://tedix.dev/terms",
	};

	return new Response(JSON.stringify(manifest, null, 2), {
		headers: {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "public, max-age=3600",
		},
	});
};
