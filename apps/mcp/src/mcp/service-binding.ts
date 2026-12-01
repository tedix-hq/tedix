import { mcpPlatformHosts } from "../platform-hosts";
import { getTedixManagedTediHost } from "./managed-mcp-auth";

/**
 * Internal Worker-to-Worker RPC for known first-party MCP servers: the tedi
 * runtime (managed `*.tedi.<domain>` hosts), Site Builder (CMS), and Docs.
 * A non-null binding means the hop never leaves the platform and the caller
 * is authenticated with the platform service token instead of a tenant
 * credential.
 */
export function resolveServiceBinding(
	mcpServerUrl: string,
	env: CloudflareEnv,
): Fetcher | null {
	try {
		const host = new URL(mcpServerUrl).hostname;
		if (getTedixManagedTediHost(mcpServerUrl) && env.TEDI_SERVICE) {
			return env.TEDI_SERVICE;
		}
		const hosts = mcpPlatformHosts(env);
		if (host === hosts.siteBuilderHostname && env.CMS) {
			return env.CMS;
		}
		if (hosts.docsAdminHostnames.includes(host) && env.DOCS) {
			return env.DOCS;
		}
	} catch {
		/* invalid URL */
	}
	return null;
}
