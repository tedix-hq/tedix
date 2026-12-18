import { MCP_SUPPORTED_PROTOCOL_VERSIONS } from "@tedix/mcp-shared/transport-protocol";
import { extractAppFromHostname } from "./hostname";
import { upstreamUnavailableResponse } from "./upstream";
import { lookupAppByHostname, resolveAppMcpConfig } from "./well-known-app";

const SERVER_CARD_SCHEMA =
	"https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";
const REGISTRY_NAME = /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/;

/**
 * Public MCP Server Card (io.modelcontextprotocol/server-card, SEP-2127) at
 * `<mcp-url>/server-card`: static identity and connection details a
 * directory can read without signing in. Served only for apps that set a
 * reverse-DNS `registryName`; never carries user or session data.
 */
export async function handleServerCard(
	hostname: string,
	env: CloudflareEnv,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
	const { app, mcpConfig, description, upstreamUnavailable } =
		await resolveAppMcpConfig(hostname, env, ctx);
	if (upstreamUnavailable) return upstreamUnavailableResponse();
	const name = mcpConfig?.registryName;
	if (!app || typeof name !== "string" || !REGISTRY_NAME.test(name)) {
		return new Response(JSON.stringify({ error: "not_found" }), {
			status: 404,
			headers: {
				"Content-Type": "application/json",
				"Cache-Control": "private, no-store",
			},
		});
	}
	const title = mcpConfig?.serverName ?? app.name;
	const websiteUrl = mcpConfig?.resourceDocumentation;
	const card = {
		$schema: SERVER_CARD_SCHEMA,
		name,
		version: mcpConfig?.serverVersion ?? "1.0.0",
		description: description ?? app.description ?? title,
		title,
		...(websiteUrl ? { websiteUrl } : {}),
		...(app.logoUrl ? { icons: [{ src: app.logoUrl }] } : {}),
		remotes: [
			{
				type: "streamable-http",
				url: `https://${hostname}/mcp`,
				supportedProtocolVersions: [...MCP_SUPPORTED_PROTOCOL_VERSIONS],
			},
		],
	};
	return new Response(JSON.stringify(card, null, 2), {
		headers: {
			"Content-Type": "application/mcp-server-card+json",
			"Access-Control-Allow-Origin": "*",
			"Access-Control-Allow-Methods": "GET",
			// Same host-partitioning caveat as the OAuth metadata: no edge cache.
			"Cache-Control": "private, no-store",
		},
	});
}

/**
 * Directory listings (the Claude connector directory, favicon crawlers) show
 * the favicon of the server URL's host. Redirect to the app's configured logo
 * so each MCP host shows its app's icon; apps without one keep the 404.
 */
export async function handleFavicon(
	hostname: string,
	env: CloudflareEnv,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
	const { app, upstreamUnavailable } = await lookupAppByHostname(
		extractAppFromHostname(hostname, env),
		hostname,
		env,
		ctx,
	);
	if (!app && upstreamUnavailable) return upstreamUnavailableResponse();
	const logoUrl = app?.logoUrl;
	if (!app || !logoUrl?.startsWith("https://")) {
		return new Response("Not found", {
			status: 404,
			headers: { "Cache-Control": "private, no-store" },
		});
	}
	return new Response(null, {
		status: 302,
		headers: {
			Location: logoUrl,
			"Cache-Control": "public, max-age=3600",
			"Cache-Tag": `app:${app.id}`,
		},
	});
}
