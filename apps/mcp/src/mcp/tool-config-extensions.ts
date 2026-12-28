import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";

export function readToolConfigExtension(
	config: ToolConfig,
	key: string,
): unknown {
	return (config as unknown as Record<string, unknown>)[key];
}

/**
 * The CMS or docs site a tool call targets. In order: the site stamped on the
 * mount (the authoring app's `cms_sites` row, or the organization that mounts
 * docs), then the mount's own `org` query parameter.
 */
export function readToolSite(
	config: object | null | undefined,
): string | undefined {
	const stamped = config as {
		_aggregateCmsSite?: unknown;
		_forwardedQueryParams?: { org?: unknown };
	} | null;
	for (const site of [
		stamped?._aggregateCmsSite,
		stamped?._forwardedQueryParams?.org,
	])
		if (typeof site === "string") return site;
}

export function readToolConfigStringArray(
	config: ToolConfig,
	key: "fileParams" | "headerParams" | "queryParams" | "runtimeOnlyParams",
): string[] {
	const raw = readToolConfigExtension(config, key);
	if (!Array.isArray(raw)) return [];
	return raw.filter((item): item is string => typeof item === "string");
}

export function readToolConfigString(
	config: ToolConfig,
	key: "_aggregateTediOrgId",
): string | undefined {
	const raw = readToolConfigExtension(config, key);
	return typeof raw === "string" ? raw : undefined;
}
