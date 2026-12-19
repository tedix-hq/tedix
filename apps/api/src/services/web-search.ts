/**
 * Public web search through organization-selected providers.
 *
 * Every dispatched attempt records its admitted payer. Gateway receipts are
 * keyed by log id so ingestion can fill in the reported charge.
 */
import {
	WEB_SEARCH_COST_SOURCE,
	WEB_SEARCH_MAX_DESCRIPTION_CHARS,
	WEB_SEARCH_MAX_RESULTS,
	WEB_SEARCH_MAX_TITLE_CHARS,
	WEB_SEARCH_MAX_URL_CHARS,
	WEB_SEARCH_PROVIDER_COST_MICROS,
	WEB_SEARCH_RATE_CARD_VERSION,
	type WebSearchOutput,
	type WebSearchPolicy,
	type WebSearchProvider,
	type WebSearchResult,
} from "@tedix/api-contract/schemas/web-search";
import type { NewTediCallCost } from "@tedix/db/schema/tedi-usage";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type {
	WebSearchAdmission,
	WebSearchRoute,
} from "./web-search-admission";

/** Search model name recorded in the cost ledger. */
export const WEB_SEARCH_LEDGER_MODEL = "web-search";

/** Collapse whitespace and control characters, then cap the length. */
function plainText(value: unknown, max: number): string | null {
	if (typeof value !== "string") return null;
	const text = value.replace(/[\p{Cc}\s]+/gu, " ").trim();
	if (!text) return null;
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function httpUrl(value: unknown): string | null {
	if (typeof value !== "string" || value.length > WEB_SEARCH_MAX_URL_CHARS)
		return null;
	try {
		const url = new URL(value);
		if (url.protocol !== "https:" && url.protocol !== "http:") return null;
		if (url.username || url.password) return null;
		return url.toString();
	} catch {
		return null;
	}
}

/**
 * A numbered markdown link labelled by host. The provider-written title stays
 * in the untrusted result body, so a citation carries no third-party prose.
 */
export function citationLink(result: WebSearchResult, index: number): string {
	const host = new URL(result.url).hostname;
	const href = result.url.replace(/\(/g, "%28").replace(/\)/g, "%29");
	return `[${index + 1}. ${host}](${href})`;
}

/** Bounded, validated results from an untrusted provider payload. */
export function normalizeWebSearchItems(
	payload: unknown,
	limit: number,
): { results: WebSearchResult[]; truncated: boolean } {
	const items =
		payload && typeof payload === "object" && "items" in payload
			? (payload as { items: unknown }).items
			: null;
	if (!Array.isArray(items)) return { results: [], truncated: false };
	const cap = Math.min(limit, WEB_SEARCH_MAX_RESULTS);
	const results: WebSearchResult[] = [];
	const seen = new Set<string>();
	for (const item of items) {
		if (results.length >= cap) break;
		if (!item || typeof item !== "object") continue;
		const raw = item as Record<string, unknown>;
		const url = httpUrl(raw.url);
		if (!url || seen.has(url)) continue;
		seen.add(url);
		results.push({
			title: plainText(raw.title, WEB_SEARCH_MAX_TITLE_CHARS) ?? url,
			url,
			description: plainText(raw.description, WEB_SEARCH_MAX_DESCRIPTION_CHARS),
			lastModified: plainText(raw.lastModifiedDate, 40),
		});
	}
	return { results, truncated: items.length > results.length };
}

/** A provider-attributed receipt; only Gateway receipts can be priced by ingestion. */
function buildWebSearchReceipt(input: {
	organizationId: string;
	tediId: string | null;
	runId: string | null;
	route: WebSearchRoute;
	gatewayLogId: string | null;
	occurredAt: string;
	success: boolean;
	callDurationMs: number;
}): NewTediCallCost {
	const { route } = input;
	const isDirectProvider = route.payer === "tenant";
	const directEstimatedCostUsd = isDirectProvider
		? input.success
			? WEB_SEARCH_PROVIDER_COST_MICROS / 1_000_000
			: null
		: null;
	return {
		id: crypto.randomUUID(),
		orgId: input.organizationId,
		tediId: input.tediId,
		// Keyed by the Gateway log so ingestion settles this row instead of
		// adding an unattributed second one. Without a log id the receipt stays
		// unpriced; ingestion must not create a second search usage row.
		gatewayLogId: input.gatewayLogId ?? `web-search:${crypto.randomUUID()}`,
		gatewayId: isDirectProvider ? `direct:${route.provider}` : route.gatewayId,
		snapshotAt: input.occurredAt,
		model: WEB_SEARCH_LEDGER_MODEL,
		provider: route.provider,
		runId: input.runId,
		sessionType: input.tediId ? "tedi" : "kernel",
		source: `${WEB_SEARCH_COST_SOURCE}:${route.payer}`,
		usageKind: "other",
		usageUnit: "units",
		usageQuantity: 1,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: 0,
		estimatedCostUsd: directEstimatedCostUsd,
		rateVersionId:
			directEstimatedCostUsd !== null ? WEB_SEARCH_RATE_CARD_VERSION : null,
		callDurationMs: input.callDurationMs,
		costBasis:
			directEstimatedCostUsd !== null ? "governed_estimate" : "unknown",
		costReason: isDirectProvider
			? input.success
				? "provider_flat_rate_estimate"
				: "provider_cost_not_reported"
			: input.gatewayLogId
				? "awaiting_gateway_cost"
				: "missing_gateway_log_id",
		sessionCount: 1,
		success: input.success,
		cached: false,
		dataQuality: input.success
			? directEstimatedCostUsd !== null
				? "ok"
				: "quarantined_no_pricing"
			: "quarantined_failed",
	};
}

/** Numeric gateway error codes only; the error text stays out of results and logs. */
async function gatewayErrorCodes(response: Response): Promise<number[]> {
	try {
		const body = (await response.json()) as { errors?: unknown } | null;
		if (!Array.isArray(body?.errors)) return [];
		return body.errors
			.map((error) => (error as { code?: unknown } | null)?.code)
			.filter((code): code is number => Number.isInteger(code))
			.slice(0, 3);
	} catch {
		return [];
	}
}

type SearchAttempt = { output: WebSearchOutput; tryFallback?: boolean };

type SearchInput = {
	policy?: Pick<WebSearchPolicy, "provider" | "fallbackProvider">;
	admit: (
		provider: WebSearchProvider,
		afterTenant: boolean,
	) => Promise<WebSearchAdmission>;
	withTedixCredits?: (
		run: () => Promise<SearchAttempt>,
	) => Promise<SearchAttempt>;
	fetch?: typeof fetch;
	query: string;
	limit: number;
	organizationId: string;
	tediId: string | null;
	runId: string | null;
	recordReceipt: (row: NewTediCallCost) => Promise<void>;
	now?: () => Date;
};

export async function runWebSearch(
	input: SearchInput,
): Promise<WebSearchOutput> {
	const run = async (
		provider: WebSearchProvider,
		afterTenant: boolean,
	): Promise<SearchAttempt> => {
		const admission = await input.admit(provider, afterTenant);
		if (!admission.allowed)
			return {
				output: { status: "unavailable", message: admission.message },
				tryFallback: true,
			};
		const dispatch = () => runAdmittedSearch(input, admission.route);
		return admission.route.payer === "tedix" && input.withTedixCredits
			? input.withTedixCredits(dispatch)
			: dispatch();
	};
	const provider = input.policy?.provider ?? "ai-gateway";
	const fallbackProvider = input.policy?.fallbackProvider;
	const primary = await run(provider, false);
	if (
		!primary.tryFallback ||
		!fallbackProvider ||
		fallbackProvider === provider
	)
		return primary.output;
	const fallback = await run(fallbackProvider, provider !== "ai-gateway");
	if (
		primary.output.status === "unavailable" &&
		fallback.output.status === "unavailable"
	) {
		const messages = new Set([primary.output.message, fallback.output.message]);
		return { status: "unavailable", message: [...messages].join(" ") };
	}
	return fallback.output;
}

async function runAdmittedSearch(
	input: SearchInput,
	route: WebSearchRoute,
): Promise<SearchAttempt> {
	const { provider } = route;
	const occurredAt = (input.now?.() ?? new Date()).toISOString();
	const started = performance.now();
	const priorLogId =
		route.payer === "tedix" ? route.binding.aiGatewayLogId : null;
	let response: Response | null = null;
	let failure: string | null = null;
	let thrownException: ReturnType<typeof safeExceptionTopology> | undefined;
	let errorCodes: number[] = [];
	try {
		const limit = Math.min(input.limit, WEB_SEARCH_MAX_RESULTS);
		response =
			route.payer === "tedix"
				? await route.binding.websearch({
						gatewayId: route.gatewayId,
						query: input.query,
						limit,
					})
				: await (input.fetch ?? fetch)(
						provider === "tavily"
							? "https://api.tavily.com/search"
							: "https://api.firecrawl.dev/v2/search",
						{
							method: "POST",
							headers: {
								Authorization: `Bearer ${route.token}`,
								"Content-Type": "application/json",
							},
							body: JSON.stringify(
								provider === "tavily"
									? {
											query: input.query,
											max_results: limit,
											search_depth: "basic",
											include_answer: false,
											include_raw_content: false,
										}
									: { query: input.query, limit, sources: ["web"] },
							),
							signal: AbortSignal.timeout(30_000),
							redirect: "manual",
						},
					);
	} catch (error) {
		thrownException = safeExceptionTopology(error);
		failure = "Web search request threw.";
	}
	const callDurationMs = performance.now() - started;
	const bindingLogId =
		route.payer === "tedix" ? route.binding.aiGatewayLogId : null;
	const gatewayLogId =
		route.payer === "tedix"
			? (response?.headers.get("cf-aig-log-id") ??
				(bindingLogId !== priorLogId ? bindingLogId : null))
			: null;
	let payload: unknown = null;
	if (response?.ok) {
		try {
			payload = await response.json();
			if (provider !== "ai-gateway") {
				const body = payload as {
					results?: unknown;
					data?: { web?: unknown };
				} | null;
				const items = provider === "tavily" ? body?.results : body?.data?.web;
				if (!Array.isArray(items)) throw new Error("Invalid search results");
				payload = {
					items: items.map((item: Record<string, unknown> | null) => ({
						url: item?.url,
						title: item?.title,
						description:
							provider === "tavily" ? item?.content : item?.description,
						lastModifiedDate: item?.published_date,
					})),
				};
			}
		} catch {
			failure = "Web search returned an unreadable response.";
		}
	} else if (response) {
		failure = `Web search failed with status ${response.status}.`;
		errorCodes = await gatewayErrorCodes(response);
	}
	// A failed dispatch can still be charged by the provider.
	try {
		await input.recordReceipt(
			buildWebSearchReceipt({
				organizationId: input.organizationId,
				tediId: input.tediId,
				runId: input.runId,
				route,
				gatewayLogId,
				occurredAt,
				success: failure === null,
				callDurationMs,
			}),
		);
	} catch (error) {
		console.error("[web-search] cost receipt not persisted", {
			organizationId: input.organizationId,
			tediId: input.tediId,
			gatewayLogId,
			exception: safeExceptionTopology(error),
		});
	}
	if (failure !== null) {
		console.warn("[web-search] search failed", {
			organizationId: input.organizationId,
			failure,
			...(errorCodes.length > 0 && { errorCodes }),
			...(thrownException && { exception: thrownException }),
		});
		// The status (never the provider body) tells the tedi and the run
		// evidence whether a retry can help.
		return {
			tryFallback:
				response !== null &&
				(response.status === 402 || response.status >= 500),
			output: {
				status: "failed",
				message: response
					? `Web search failed (HTTP ${response.status}${errorCodes.length ? `, code ${errorCodes.join(", ")}` : ""}). Try again later.`
					: "Web search failed. Try again later.",
			},
		};
	}
	const { results, truncated } = normalizeWebSearchItems(payload, input.limit);
	return {
		output: {
			status: "ok",
			query: input.query,
			trust: "untrusted",
			results,
			citations: results.map((result, index) => citationLink(result, index)),
			truncated,
		},
	};
}
