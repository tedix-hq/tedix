import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	EXPECTED_CONTENT_OPERATOR_TOOLS,
	EXPECTED_THEME_CONTROL_TOOLS,
	missingExpected,
	type SiteBuilderTool,
} from "./mcp-surface-tools";
import { readSiteBuilderRpcEnvelope } from "./site-builder-rpc";

const MCP_PROTOCOL_VERSION = "2026-07-28";
const MCP_PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";
const MCP_CLIENT_CAPABILITIES_META_KEY =
	"io.modelcontextprotocol/clientCapabilities";

type SiteBuilderReadback = {
	missingExpectedContentOperatorTools: string[];
	missingExpectedThemeTools: string[];
	authorReadback?: {
		count: number | null;
		durationMs: number;
		fastPath: string | null;
		nativeStatus: number | null;
		source: string;
	};
	bylineReadback?: {
		count: number | null;
		durationMs: number;
		fastPath: string | null;
		filterStrategy: string | null;
		scannedItems: number | null;
		status: "ok" | "skipped";
	};
	operatorReadback?: {
		collectionCount: number | null;
		databaseRuntime: string | null;
		durationMs: number;
		fastPath: string | null;
		mediaRuntime: string | null;
		orgSlug: string | null;
	};
	previewStatus?: unknown;
	toolCount: number;
};

type SiteBuilderOptions = {
	url: string;
	connectionLabel: string;
	requireFastPath: boolean;
	skipOperatorReadback: boolean;
	skipPreviewStatus: boolean;
};

export async function validateSiteBuilderSurface(
	options: SiteBuilderOptions,
	issues: string[],
) {
	async function siteBuilderRpcProbe<T>(
		method: string,
		params?: unknown,
	): Promise<{ durationMs: number; fastPath: string | null; result: T }> {
		const token = Bun.env.PLATFORM_SERVICE_TOKEN;
		if (!token) {
			throw new Error(
				"PLATFORM_SERVICE_TOKEN is required for Site Builder MCP validation",
			);
		}

		const requestId = crypto.randomUUID();
		const startedAt = Date.now();
		const rpcParams: Record<string, unknown> = {
			...(isRecord(params) ? params : {}),
			_meta: {
				[MCP_PROTOCOL_VERSION_META_KEY]: MCP_PROTOCOL_VERSION,
				[MCP_CLIENT_CAPABILITIES_META_KEY]: { extensions: {} },
			},
		};
		const targetName =
			method === "tools/call" && typeof rpcParams.name === "string"
				? rpcParams.name
				: undefined;
		const response = await fetch(options.url, {
			method: "POST",
			headers: {
				Accept: "application/json, text/event-stream",
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
				"MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
				"Mcp-Method": method,
				...(targetName ? { "Mcp-Name": targetName } : {}),
				"X-Tedix-Connection-Label": options.connectionLabel,
			},
			body: JSON.stringify({
				id: requestId,
				jsonrpc: "2.0",
				method,
				params: rpcParams,
			}),
		});
		const durationMs = Date.now() - startedAt;

		// Studio negotiates JSON vs SSE per request (mountMcp responseMode "auto"),
		// so the body must be read through the negotiating reader, not JSON.parse.
		const body = await readSiteBuilderRpcEnvelope(response, requestId);

		if (!response.ok || body.error) {
			throw new Error(
				`Site Builder MCP ${method} failed (${response.status}): ${
					body.error?.message ?? response.statusText
				}`,
			);
		}
		if (
			method === "tools/call" &&
			(!isRecord(body.result) || body.result.resultType !== "complete")
		) {
			throw new Error(
				`Site Builder MCP tools/call returned an invalid resultType: ${
					isRecord(body.result)
						? String(body.result.resultType)
						: "missing result"
				}`,
			);
		}

		return {
			durationMs,
			fastPath: response.headers.get("X-Tedix-CMS-Fast-Path"),
			result: body.result as T,
		};
	}

	async function siteBuilderRpc<T>(
		method: string,
		params?: unknown,
	): Promise<T> {
		return (await siteBuilderRpcProbe<T>(method, params)).result;
	}

	const discovery = await siteBuilderRpc<{
		supportedVersions?: string[];
	}>("server/discover", {});
	if (!discovery.supportedVersions?.includes(MCP_PROTOCOL_VERSION)) {
		throw new Error(
			`Site Builder MCP server/discover did not advertise ${MCP_PROTOCOL_VERSION}`,
		);
	}
	const list = await siteBuilderRpc<{ tools: SiteBuilderTool[] }>("tools/list");
	const liveToolsByName = new Map(list.tools.map((tool) => [tool.name, tool]));
	const toolNames = list.tools.map((tool) => tool.name);
	const missingThemeTools = missingExpected(
		EXPECTED_THEME_CONTROL_TOOLS,
		toolNames,
	);
	const missingContentOperatorTools = missingExpected(
		EXPECTED_CONTENT_OPERATOR_TOOLS,
		toolNames,
	);
	if (missingThemeTools.length > 0) {
		issues.push(
			`Site Builder MCP missing theme-control tools: ${missingThemeTools.join(", ")}`,
		);
	}
	if (missingContentOperatorTools.length > 0) {
		issues.push(
			`Site Builder MCP missing content-operator tools: ${missingContentOperatorTools.join(", ")}`,
		);
	}

	const siteBuilder: SiteBuilderReadback = {
		toolCount: list.tools.length,
		missingExpectedThemeTools: missingThemeTools,
		missingExpectedContentOperatorTools: missingContentOperatorTools,
	};

	if (!options.skipPreviewStatus) {
		const status = await siteBuilderRpc("tools/call", {
			name: "theme_preview_status",
			arguments: {},
		});
		siteBuilder.previewStatus = status;
	}

	if (!options.skipOperatorReadback) {
		const readback = await siteBuilderRpcProbe<{
			content?: Array<{ text?: string; type?: string }>;
			structuredContent?: unknown;
		}>("tools/call", {
			name: "get_site_overview",
			arguments: {
				includeMenus: false,
				includePlugins: false,
				includeTaxonomies: false,
				maxFieldsPerCollection: 4,
			},
		});
		const text = readback.result.content?.[0]?.text;
		let overview: Record<string, unknown> | undefined;
		try {
			overview =
				typeof text === "string"
					? (JSON.parse(text) as Record<string, unknown>)
					: undefined;
		} catch {
			overview = undefined;
		}

		const collections = Array.isArray(overview?.collections)
			? overview.collections
			: null;
		const mediaRuntime =
			overview?.mediaRuntime &&
			typeof overview.mediaRuntime === "object" &&
			!Array.isArray(overview.mediaRuntime)
				? String(
						(overview.mediaRuntime as Record<string, unknown>)
							.responsiveSrcsetStatus ?? "",
					) || null
				: null;
		const databaseRuntime =
			overview?.databaseRuntime &&
			typeof overview.databaseRuntime === "object" &&
			!Array.isArray(overview.databaseRuntime)
				? String(
						(overview.databaseRuntime as Record<string, unknown>)
							.currentBackend ?? "",
					) || null
				: null;

		if (!overview?.orgSlug) {
			issues.push(
				"Site Builder MCP get_site_overview readback did not return orgSlug",
			);
		}
		if (!collections) {
			issues.push(
				"Site Builder MCP get_site_overview readback did not return collections",
			);
		}
		if (!Array.isArray(overview?.operatorHints)) {
			issues.push(
				"Site Builder MCP get_site_overview readback did not return operatorHints",
			);
		}
		if (!mediaRuntime) {
			issues.push(
				"Site Builder MCP get_site_overview readback did not return mediaRuntime",
			);
		}
		if (!databaseRuntime) {
			issues.push(
				"Site Builder MCP get_site_overview readback did not return databaseRuntime",
			);
		}
		if (options.requireFastPath && readback.fastPath !== "sandbox-free") {
			issues.push(
				`Site Builder MCP get_site_overview did not use sandbox-free fast path (header=${readback.fastPath ?? "missing"})`,
			);
		}

		siteBuilder.operatorReadback = {
			collectionCount: collections?.length ?? null,
			databaseRuntime,
			durationMs: readback.durationMs,
			fastPath: readback.fastPath,
			mediaRuntime,
			orgSlug: typeof overview?.orgSlug === "string" ? overview.orgSlug : null,
		};

		const authorReadback = await siteBuilderRpcProbe<{
			content?: Array<{ text?: string; type?: string }>;
			structuredContent?: unknown;
		}>("tools/call", {
			name: "list_content_authors",
			arguments: { collection: "posts" },
		});
		const authorText = authorReadback.result.content?.[0]?.text;
		let authorPayload: Record<string, unknown> | undefined;
		try {
			authorPayload =
				typeof authorText === "string"
					? (JSON.parse(authorText) as Record<string, unknown>)
					: undefined;
		} catch {
			authorPayload = undefined;
		}
		const authorData = isRecord(authorPayload?.data)
			? authorPayload.data
			: authorPayload;
		const authorItems = Array.isArray(authorData?.items)
			? authorData.items
			: null;
		const tedixMeta = isRecord(authorData?._tedix)
			? authorData._tedix
			: isRecord(authorPayload?._tedix)
				? authorPayload._tedix
				: null;
		const authorSource =
			typeof tedixMeta?.source === "string" ? tedixMeta.source : "native";
		const nativeStatus =
			typeof tedixMeta?.nativeStatus === "number"
				? tedixMeta.nativeStatus
				: null;

		if (!authorItems) {
			issues.push(
				"Site Builder MCP list_content_authors readback did not return data.items",
			);
		}
		if (
			authorItems?.some((item) => {
				if (!isRecord(item)) return true;
				if (typeof item.id !== "string") return true;
				if (authorSource === "native") return false;
				return (
					typeof item.filterableByAuthorId !== "boolean" ||
					typeof item.source !== "string"
				);
			})
		) {
			issues.push(
				"Site Builder MCP list_content_authors readback returned items without tedi-safe source/filter metadata",
			);
		}
		if (
			authorSource !== "native" &&
			authorSource !== "content_list_authorId_fallback" &&
			authorSource !== "content_list_byline_fallback"
		) {
			issues.push(
				`Site Builder MCP list_content_authors returned unexpected source: ${authorSource}`,
			);
		}
		if (options.requireFastPath && authorReadback.fastPath !== "sandbox-free") {
			issues.push(
				`Site Builder MCP list_content_authors did not use sandbox-free fast path (header=${authorReadback.fastPath ?? "missing"})`,
			);
		}

		siteBuilder.authorReadback = {
			count: authorItems?.length ?? null,
			durationMs: authorReadback.durationMs,
			fastPath: authorReadback.fastPath,
			nativeStatus,
			source: authorSource,
		};

		const bylineCandidate = authorItems?.find(
			(item) =>
				isRecord(item) &&
				item.filterableByAuthorId === false &&
				(typeof item.bylineId === "string" || typeof item.id === "string"),
		);
		if (isRecord(bylineCandidate)) {
			const bylineId =
				typeof bylineCandidate.bylineId === "string"
					? bylineCandidate.bylineId
					: String(bylineCandidate.id);
			const bylineReadback = await siteBuilderRpcProbe<{
				content?: Array<{ text?: string; type?: string }>;
			}>("tools/call", {
				name: "list_content_byline_entries",
				arguments: {
					collection: "posts",
					bylineId,
					limit: 3,
					scanLimit: 50,
				},
			});
			const bylineText = bylineReadback.result.content?.[0]?.text;
			let bylinePayload: Record<string, unknown> | undefined;
			try {
				bylinePayload =
					typeof bylineText === "string"
						? (JSON.parse(bylineText) as Record<string, unknown>)
						: undefined;
			} catch {
				bylinePayload = undefined;
			}
			const bylineData = isRecord(bylinePayload?.data)
				? bylinePayload.data
				: bylinePayload;
			const bylineItems = Array.isArray(bylineData?.items)
				? bylineData.items
				: null;
			const bylineMeta = isRecord(bylineData?._tedix)
				? bylineData._tedix
				: null;
			const filterStrategy =
				typeof bylineMeta?.filterStrategy === "string"
					? bylineMeta.filterStrategy
					: null;
			const scannedItems =
				typeof bylineMeta?.scannedItems === "number"
					? bylineMeta.scannedItems
					: null;
			if (!bylineItems) {
				issues.push(
					"Site Builder MCP list_content_byline_entries readback did not return data.items",
				);
			}
			if (filterStrategy !== "bounded_hydrated_byline_scan") {
				issues.push(
					`Site Builder MCP list_content_byline_entries returned unexpected filter strategy: ${filterStrategy ?? "missing"}`,
				);
			}
			if (
				options.requireFastPath &&
				bylineReadback.fastPath !== "sandbox-free"
			) {
				issues.push(
					`Site Builder MCP list_content_byline_entries did not use sandbox-free fast path (header=${bylineReadback.fastPath ?? "missing"})`,
				);
			}
			siteBuilder.bylineReadback = {
				count: bylineItems?.length ?? null,
				durationMs: bylineReadback.durationMs,
				fastPath: bylineReadback.fastPath,
				filterStrategy,
				scannedItems,
				status: "ok",
			};
		} else {
			siteBuilder.bylineReadback = {
				count: null,
				durationMs: 0,
				fastPath: null,
				filterStrategy: null,
				scannedItems: null,
				status: "skipped",
			};
		}
	}
	return { siteBuilder, liveToolsByName };
}
