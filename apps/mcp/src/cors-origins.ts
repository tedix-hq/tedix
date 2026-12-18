import type { AppMetadata } from "@tedix/api-contract/schemas/app";

export function getCorsOrigins(env: CloudflareEnv): string[] {
	const origins: string[] = [];

	const envUrls = [env.MCP_URL, env.MCP_UI_URL, env.API_URL].filter(Boolean);

	for (const urlStr of envUrls) {
		if (!urlStr) continue;
		try {
			const url = new URL(urlStr);
			origins.push(url.origin);

			const hostParts = url.hostname.split(".");
			if (hostParts.length > 2) {
				const rootDomain = hostParts.slice(-2).join(".");
				origins.push(`${url.protocol}//${rootDomain}`);
			}
		} catch {
			// Invalid URL, skip
		}
	}

	return [...new Set(origins)];
}

export function buildCorsOrigins(
	env: CloudflareEnv,
	appMetadata?: AppMetadata | null,
): string[] {
	const envOrigins = getCorsOrigins(env);
	const appOrigins = appMetadata?.mcpConfig?.corsOrigins ?? [];
	return [...new Set([...envOrigins, ...appOrigins])];
}
