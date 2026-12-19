/** `tedix work` finds every Work tool through the gateway's native catalog pair. */
export const WORK_CATALOG_SCOPE = "mcp:catalog.read";

/** Work access without the catalog read that `tedix work` needs to find its tools. */
export function lacksWorkCatalogScope(scopes: readonly string[]): boolean {
	return (
		scopes.some((scope) => scope.startsWith("mcp:work.")) &&
		!scopes.includes(WORK_CATALOG_SCOPE)
	);
}

/** Explain a limited principal without granting it anything or replacing it. */
export function workCatalogScopeMessage(
	workspace: string,
	scopes: readonly string[],
): string {
	const wanted = [...new Set([...scopes, WORK_CATALOG_SCOPE])].join(",");
	return (
		`This external-agent principal holds [${scopes.join(", ")}] but not ${WORK_CATALOG_SCOPE}, which \`tedix work\` needs to find Work tools such as list_work_item_cli_rows. Nothing was claimed. ` +
		"Scopes are fixed when a principal is enrolled, so the CLI will not add this permission or replace the identity. " +
		`For new sessions, the signed-in owner can request \`tedix -w ${workspace} agent repair --organization <id> --agent-harness <name> --agent-scopes ${wanted}\`. Existing sessions keep their original enrollment.`
	);
}
