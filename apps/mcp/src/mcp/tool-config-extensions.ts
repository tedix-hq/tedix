import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";

export function readToolConfigExtension(
	config: ToolConfig,
	key: string,
): unknown {
	return (config as unknown as Record<string, unknown>)[key];
}

/**
 * The CMS or docs site a tool call targets: the authoring app's site from
 * `cms_sites`. Apps with a stored `connectionLabel` and no `cms_sites` row,
 * such as a docs mount, still select their site with that label.
 */
export function readToolSite(
	config: object | null | undefined,
	connectionLabel: string | undefined,
): string | undefined {
	const stamped = config as {
		_aggregateCmsSite?: unknown;
		_aggregateConnectionLabel?: unknown;
	} | null;
	for (const site of [
		stamped?._aggregateCmsSite,
		stamped?._aggregateConnectionLabel,
	])
		if (typeof site === "string") return site;
	return connectionLabel;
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
