export function isDescopeAppIssuer(issuer: string): boolean {
	try {
		return new URL(issuer).pathname.startsWith("/v1/apps/");
	} catch {
		return false;
	}
}

/** A Descope app issuer such as `/v1/apps/agentic/<project>/<app>` of this project. */
export function isProjectAppIssuer(issuer: string, projectId: string): boolean {
	if (!isDescopeAppIssuer(issuer)) return false;
	return new URL(issuer).pathname
		.slice("/v1/apps/".length)
		.split("/")
		.includes(projectId);
}
