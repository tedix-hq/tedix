import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { validateUrl } from "@tedix/ssrf-guard";
import type { ToolExecutionContext } from "./handler-types";

/** Validate external URL — prevents SSRF against internal services */
export function validateExternalUrl(
	baseUrl: string,
	isDev: boolean,
): string | null {
	// In dev, also allow tedix-owned hosts (e.g. retail-bench.tedix.tech) so
	// external tools can reach our own tunnel'd dev services; prod stays locked
	// (allowInternalHosts is false unless isDev). Private/loopback IPs always blocked.
	return validateUrl(baseUrl, { allowHttp: isDev, allowInternalHosts: isDev });
}

export function attachExternalSourceProvenance(
	data: unknown,
	requestUrl: string,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
): unknown {
	const declared = config.sourceProvenance;
	if (!declared) return data;

	const provenance = {
		provider: declared.provider ?? new URL(requestUrl).hostname,
		sourceUrl: requestUrl,
		...(declared.documentationUrl
			? { documentationUrl: declared.documentationUrl }
			: {}),
		queriedAt: new Date().toISOString(),
		appId: ctx.app.id,
		appSlug: ctx.app.slug,
		organizationId:
			ctx.callerIdentity?.organizationId ?? ctx.app.organizationId ?? null,
		tediId: ctx.callerIdentity?.tediId ?? null,
		userId: ctx.callerIdentity?.userId ?? null,
		toolId: ctx.toolId,
		traceId: ctx.traceId ?? null,
		executionId: ctx.executionId ?? ctx.requestId,
		...(declared.rateBudget ? { rateBudget: declared.rateBudget } : {}),
	};

	if (data && typeof data === "object" && !Array.isArray(data)) {
		return {
			...(data as Record<string, unknown>),
			_tedixProvenance: provenance,
		};
	}
	return { data, _tedixProvenance: provenance };
}
