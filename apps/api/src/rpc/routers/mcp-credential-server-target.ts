import { getAppByDomain } from "@tedix/db/queries/app-records";
import { getAppByUniqueSlug } from "@tedix/db/queries/apps";
import { getTediByGlobalSlug } from "@tedix/db/queries/tedi-slug-lookups";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import type { BaseContext } from "../orpc";

export async function resolveAppForServerUrl(
	context: BaseContext,
	serverUrl: string,
): Promise<{
	slug: string;
	id: string;
	organizationId: string;
	mcpConfig: Record<string, unknown> | null;
} | null> {
	let host: string;
	try {
		host = new URL(serverUrl).hostname;
	} catch {
		return null;
	}
	const subdomainMatch = host.match(/^([^.]+)\.mcp\.(tedix\.dev|tedix\.tech)$/);
	const localMatch = host.match(/^([^.]+)\.mcp\.localhost$/);
	const slug = subdomainMatch?.[1] ?? localMatch?.[1] ?? null;
	const app = slug
		? await getAppByUniqueSlug(context.db, slug)
		: await getAppByDomain(context.db, host);
	if (!app) return null;
	return {
		slug: app.slug,
		id: app.id,
		organizationId: app.organizationId,
		mcpConfig:
			(app.metadata?.mcpConfig as Record<string, unknown> | null | undefined) ??
			null,
	};
}

/**
 * Resolve a tedi from a *.tedi.{domain} server URL.
 * Returns the tedi record if the URL matches a tedi subdomain pattern.
 */
export async function resolveTediForServerUrl(
	context: BaseContext,
	serverUrl: string,
): Promise<{
	slug: string;
	id: string;
	organizationId: string;
	descopeMcpResourceId: string | null;
} | null> {
	let host: string;
	try {
		host = new URL(serverUrl).hostname;
	} catch {
		return null;
	}
	// Match {slug}.tedi.{tedix.dev|tedix.tech} or {slug}.tedi.localhost
	const subdomainMatch = host.match(
		/^([^.]+)\.tedi\.(tedix\.dev|tedix\.tech)$/,
	);
	const localMatch = host.match(/^([^.]+)\.tedi\.localhost$/);
	const slug = subdomainMatch?.[1] ?? localMatch?.[1] ?? null;
	if (!slug) return null;

	const tedi = await getTediByGlobalSlug(context.db, slug);
	if (!tedi) return null;

	return {
		slug: tedi.slug,
		id: tedi.id,
		organizationId: tedi.organizationId,
		descopeMcpResourceId: tedi.descopeMcpResourceId ?? null,
	};
}

export function getMcpBaseDomain(
	env: Pick<CloudflareEnv, "ENVIRONMENT" | "MCP_URL" | "PLATFORM_DOMAIN">,
): string {
	// The installation's own edge decides tenant MCP hostnames: MCP_URL arrives
	// through the installation manifest's worker vars, so `{app}.mcp.{domain}`
	// follows it. First-party defaults remain for lanes with no MCP_URL set.
	try {
		const host = env.MCP_URL ? new URL(env.MCP_URL).hostname : "";
		const dot = host.indexOf(".");
		if (dot > 0) return host.slice(dot + 1);
	} catch {
		/* fall through to the environment default */
	}
	return platformDomain(env);
}
