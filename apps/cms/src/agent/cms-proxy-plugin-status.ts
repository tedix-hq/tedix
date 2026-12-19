import { callCmsRest } from "./cms-proxy-rest";
import {
	apiData,
	type CmsProxyContext,
	type ToolResult,
} from "./cms-proxy-runtime";
import { unwrapCmsToolResult } from "./tool-result";

const unwrapInspectionResult = (result: ToolResult): unknown =>
	unwrapCmsToolResult(result, "CMS proxy inspection");

function pluginItems(value: unknown): Array<Record<string, unknown>> {
	const data = apiData(value);
	const items = data?.items;
	return Array.isArray(items)
		? items.filter(
				(item): item is Record<string, unknown> =>
					item !== null && typeof item === "object" && !Array.isArray(item),
			)
		: [];
}

function filterPluginItems(
	items: Array<Record<string, unknown>>,
	args: Record<string, unknown>,
): Array<Record<string, unknown>> {
	const source = typeof args.source === "string" ? args.source : undefined;
	const status = typeof args.status === "string" ? args.status : undefined;

	return items.filter((item) => {
		if (source && item.source !== source) return false;
		if (status && item.status !== status) return false;
		return true;
	});
}

function pluginSourceCounts(
	items: Array<Record<string, unknown>>,
): Record<string, number> {
	return items.reduce<Record<string, number>>((counts, item) => {
		const source = typeof item.source === "string" ? item.source : "unknown";
		counts[source] = (counts[source] ?? 0) + 1;
		return counts;
	}, {});
}

function pluginStatusCounts(
	items: Array<Record<string, unknown>>,
): Record<string, number> {
	return items.reduce<Record<string, number>>((counts, item) => {
		const status = typeof item.status === "string" ? item.status : "unknown";
		counts[status] = (counts[status] ?? 0) + 1;
		return counts;
	}, {});
}

function pluginHasRecord(item: Record<string, unknown>, key: string): boolean {
	const value = item[key];
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pluginHasCompatibilityWarning(item: Record<string, unknown>): boolean {
	const candidates = [
		item.compatibility,
		item.envCompatibility,
		item.compatibilityWarnings,
		item.envCompatibilityWarnings,
		item.mismatches,
		item.envMismatches,
		item.warning,
		item.error,
	];

	return candidates.some((value) => {
		if (typeof value === "string") return value.length > 0;
		if (Array.isArray(value)) return value.length > 0;
		if (value !== null && typeof value === "object") {
			const record = value as Record<string, unknown>;
			if (record.compatible === false) return true;
			if (record.ok === false) return true;
			if (Array.isArray(record.mismatches)) {
				return record.mismatches.length > 0;
			}
		}
		return false;
	});
}

function pluginRegistrySignalSummary(items: Array<Record<string, unknown>>) {
	const registryItems = items.filter((item) => item.source === "registry");
	return {
		withRequires: registryItems.filter((item) =>
			pluginHasRecord(item, "requires"),
		).length,
		withArtifacts: registryItems.filter((item) =>
			pluginHasRecord(item, "artifacts"),
		).length,
		withProfileSections: registryItems.filter((item) =>
			pluginHasRecord(item, "sections"),
		).length,
		withSbom: registryItems.filter((item) => pluginHasRecord(item, "sbom"))
			.length,
		withCompatibilityWarnings: registryItems.filter(
			pluginHasCompatibilityWarning,
		).length,
	};
}

export async function pluginList(
	ctx: CmsProxyContext,
	args: Record<string, unknown>,
): Promise<ToolResult> {
	const result = await callCmsRest(ctx, "plugin_list", {});
	if (result.isError) return result;

	const parsed = unwrapInspectionResult(result);
	const items = filterPluginItems(pluginItems(parsed), args);
	const payload = {
		items,
		summary: {
			total: items.length,
			bySource: pluginSourceCounts(items),
			byStatus: pluginStatusCounts(items),
			registrySignals: pluginRegistrySignalSummary(items),
		},
	};
	return {
		content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
		structuredContent: payload,
	} as ToolResult;
}

export async function registryStatus(
	ctx: CmsProxyContext,
): Promise<ToolResult> {
	const [manifestResult, pluginsResult, updatesResult] = await Promise.all([
		callCmsRest(ctx, "manifest_get", {}),
		callCmsRest(ctx, "plugin_list", {}),
		pluginUpdates(ctx),
	]);

	const pluginListError = pluginsResult.isError
		? (pluginsResult.content[0]?.text ?? "plugin_list failed")
		: null;
	if (pluginListError) {
		return {
			content: [{ type: "text", text: pluginListError }],
			isError: true,
		};
	}

	const manifest = manifestResult.isError
		? null
		: apiData(unwrapInspectionResult(manifestResult));
	const plugins = pluginItems(unwrapInspectionResult(pluginsResult));
	const updates = updatesResult.isError
		? []
		: pluginItems(unwrapInspectionResult(updatesResult));
	const payload = {
		registry: {
			installationState: "unverified",
			reason:
				"The parent CMS runtime can inject a tenant-qualified plugin host for an exact canary site, but this inspection does not verify that binding or a successful signed install.",
			policy:
				"Keep customer-site installs and updates held until a signed zero-access plugin passes install-hook and private-route proof on a disposable site.",
			manifestVisible: Boolean(manifest),
			manifestError: manifestResult.isError
				? (manifestResult.content[0]?.text ?? "manifest_get failed")
				: undefined,
		},
		plugins: {
			total: plugins.length,
			bySource: pluginSourceCounts(plugins),
			byStatus: pluginStatusCounts(plugins),
			registryInstalled: plugins.filter(
				(plugin) => plugin.source === "registry",
			).length,
			registrySignals: pluginRegistrySignalSummary(plugins),
			items: plugins,
		},
		updates: {
			total: updates.length,
			items: updates,
			registrySignals: pluginRegistrySignalSummary(updates),
			warning: updatesResult.isError
				? (updatesResult.content[0]?.text ?? "plugin_updates failed")
				: (apiData(unwrapInspectionResult(updatesResult))?.warning ??
					undefined),
		},
	};

	return {
		content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
		structuredContent: payload,
	} as ToolResult;
}

export async function pluginUpdates(ctx: CmsProxyContext): Promise<ToolResult> {
	const result = await callCmsRest(ctx, "plugin_updates", {});
	if (!result.isError) return result;

	const text = result.content[0]?.text ?? "";
	if (
		text.includes("MARKETPLACE_NOT_CONFIGURED") ||
		text.includes("REGISTRY_NOT_CONFIGURED")
	) {
		return {
			content: [
				{
					type: "text",
					text: JSON.stringify(
						{
							data: {
								items: [],
								warning:
									"Plugin update source is not configured; returning an empty update list.",
							},
						},
						null,
						2,
					),
				},
			],
		};
	}

	return result;
}
