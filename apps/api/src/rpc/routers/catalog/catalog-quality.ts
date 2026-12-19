import type { Source } from "@tedix/api-contract/schemas/catalog";
import type { CatalogQuality } from "@tedix/api-contract/schemas/catalog-apps";
import { canonicalCatalogCategory } from "@tedix/db/queries/catalog/category-filters";
import type { getCatalogAppBySlugWithRelations } from "@tedix/db/queries/catalog/list-with-relations";

export type DiscoverabilityPriority = "high" | "medium" | "low";

export type DiscoverabilityTip = {
	tip: string;
	priority: DiscoverabilityPriority;
};

export type DiscoverabilityCriterion = {
	label: string;
	score: number;
	max: number;
};

export type DiscoverabilityLabel = "Excellent" | "Good" | "Fair" | "Low";

export type PrimaryListing = {
	source: Source;
	sourceAppId: string | null;
};

export function getDaysSince(
	dateString: string | null | undefined,
): number | null {
	if (!dateString) return null;
	const date = new Date(dateString);
	if (Number.isNaN(date.getTime())) return null;
	return Math.max(0, Math.floor((Date.now() - date.getTime()) / 86400000));
}

export function hasUsableLogo(
	logoUrl: string | null | undefined,
	svgLogo: string | null | undefined,
): boolean {
	if (svgLogo) return true;
	if (!logoUrl) return false;
	return !logoUrl.startsWith("connectors://");
}

export function sanitizePublicText(
	value: string | null | undefined,
): string | null {
	if (typeof value !== "string") return null;
	const normalized = value
		.replace(/\\r\\n/g, "\n")
		.replace(/\\n/g, "\n")
		.replace(/\\r/g, "\n")
		.replace(/\\t/g, " ")
		.replace(/\r\n?/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return normalized.length > 0 ? normalized : null;
}

export function publicLogoUrl(
	logoUrl: string | null | undefined,
): string | null {
	if (!logoUrl) return null;
	const trimmed = logoUrl.trim();
	if (!/^https?:\/\//i.test(trimmed)) return null;
	if (/^data:image\//i.test(trimmed)) return null;
	if (trimmed.startsWith("connectors://")) return null;
	return trimmed;
}

export function publicCategory(
	category: string | null | undefined,
): string | null {
	return canonicalCatalogCategory(category) ?? category ?? null;
}

export function publicCategories(
	categories: string[] | null | undefined,
): string[] | null {
	const normalized =
		categories
			?.map(publicCategory)
			.filter((category): category is string => Boolean(category)) ?? [];
	return normalized.length > 0 ? Array.from(new Set(normalized)) : null;
}

export function syncLogSourceLabel(
	source: string | null | undefined,
	details: unknown,
): string | null {
	if (source) return source;
	if (!details || typeof details !== "object" || Array.isArray(details)) {
		return null;
	}
	const detailRecord = details as Record<string, unknown>;
	const detailSource = detailRecord.source;
	return typeof detailSource === "string" && detailSource.trim()
		? detailSource.trim()
		: null;
}

export function calculateCatalogQuality(
	app: {
		name?: string | null;
		slug?: string | null;
		description?: string | null;
		category?: string | null;
		developer?: string | null;
		website?: string | null;
		logoUrl?: string | null;
		systemHints?: {
			svgLogo?: string | null;
		} | null;
		mcpToolCount?: number | null;
		connectorType?: string | null;
		healthStatus?: string | null;
		lastSyncedAt?: string | null;
		updatedAt?: string | null;
		scores?: {
			overall?: number | null;
			trust?: number | null;
			freshness?: number | null;
		} | null;
	},
	primaryListing?: PrimaryListing | null,
): CatalogQuality {
	const signals: string[] = [];
	const descriptionLength = (app.description ?? "").trim().length;
	const daysSinceSync = getDaysSince(app.lastSyncedAt ?? app.updatedAt ?? null);
	const logoUrl = app.logoUrl ?? null;
	const svgLogo = app.systemHints?.svgLogo ?? null;
	const logoStatus: CatalogQuality["logoStatus"] = svgLogo
		? "inline_svg"
		: !logoUrl
			? "missing"
			: logoUrl.startsWith("connectors://")
				? "internal_url"
				: logoUrl.includes("/app_catalog/")
					? "normalized"
					: "external_url";
	const source = primaryListing?.source ?? null;
	const sourceConfidence: CatalogQuality["sourceConfidence"] =
		source === "official" || source === "tedix"
			? "official"
			: source === "chatgpt" || source === "claude"
				? primaryListing?.sourceAppId
					? "high"
					: "medium"
				: source
					? "medium"
					: "low";
	const freshnessStatus: CatalogQuality["freshnessStatus"] =
		daysSinceSync === null
			? "unknown"
			: daysSinceSync <= 7
				? "fresh"
				: daysSinceSync <= 45
					? "aging"
					: "stale";
	let score = 0;
	let missingField = false;
	const flagMissing = (signal: string) => {
		missingField = true;
		signals.push(signal);
	};
	if (app.name && app.slug) score += 10;
	else flagMissing("Missing stable name or slug.");
	if (descriptionLength >= 120) score += 18;
	else if (descriptionLength >= 60) score += 12;
	else if (descriptionLength >= 24) score += 6;
	else signals.push("Description is thin.");
	if (app.category) score += 8;
	else flagMissing("Category missing.");
	if (app.developer) score += 8;
	else flagMissing("Developer missing.");
	if (app.website) score += 8;
	if (logoStatus === "normalized" || logoStatus === "inline_svg") score += 14;
	else if (logoStatus === "external_url") score += 10;
	else flagMissing("Renderable logo missing.");
	if ((app.mcpToolCount ?? 0) > 0 || app.connectorType !== "MCP") score += 14;
	else signals.push("No MCP tools discovered yet.");
	if (app.healthStatus === "healthy") score += 10;
	else if (app.healthStatus === "requires_auth") score += 7;
	else if (app.healthStatus === "unknown") score += 5;
	else if (app.healthStatus) signals.push(`Health is ${app.healthStatus}.`);
	if (freshnessStatus === "fresh") score += 10;
	else if (freshnessStatus === "aging") score += 6;
	else signals.push("Catalog data is stale or unsynced.");
	const storedOverall = app.scores?.overall;
	if (typeof storedOverall === "number" && Number.isFinite(storedOverall)) {
		score = Math.round(
			score * 0.7 + Math.max(0, Math.min(100, storedOverall)) * 0.3,
		);
	}
	score = Math.max(0, Math.min(100, Math.round(score)));
	const label: CatalogQuality["label"] =
		score >= 85
			? "Excellent"
			: score >= 70
				? "Good"
				: score >= 50
					? "Fair"
					: "Thin";
	const status: CatalogQuality["status"] =
		app.healthStatus === "blocked" || app.healthStatus === "unhealthy"
			? "quarantined"
			: score < 50 || logoStatus === "missing"
				? "thin"
				: missingField
					? "needs_review"
					: "publishable";
	return {
		score,
		label,
		status,
		logoStatus,
		sourceConfidence,
		freshnessStatus,
		signals: signals.slice(0, 5),
	};
}

export function calculateDiscoverability(
	result: Awaited<ReturnType<typeof getCatalogAppBySlugWithRelations>>,
) {
	if (!result) {
		return {
			score: 0,
			label: "Low" as DiscoverabilityLabel,
			criteria: [] as DiscoverabilityCriterion[],
			tips: [] as DiscoverabilityTip[],
		};
	}
	const description = (result.description || "").trim();
	const descriptionLength = description.length;
	const promptCount = result.richContent?.examplePrompts?.length ?? 0;
	const discoveryKeywordCount = result.keywordsForDiscovery?.length ?? 0;
	const triggerKeywordCount = result.keywordsForTriggering?.length ?? 0;
	const keywordTotal = discoveryKeywordCount + triggerKeywordCount;
	const screenshotCount = result.screenshots?.length ?? 0;
	const toolCount = result.mcpToolCount ?? 0;
	const resourceCount = result.mcpResourceCount ?? 0;
	const resourceTemplateCount = result.resourceTemplates?.length ?? 0;
	const mcpPromptCount = result.mcpPromptCount ?? 0;
	const mcpInventoryCount =
		toolCount + resourceCount + resourceTemplateCount + mcpPromptCount;
	const describedTools =
		result.tools?.filter((t) => (t.description || "").trim().length >= 20)
			.length ?? 0;
	const daysSinceSync = getDaysSince(
		result.lastSyncedAt || result.updatedAt || null,
	);
	const descriptionScore =
		descriptionLength >= 140
			? 20
			: descriptionLength >= 80
				? 14
				: descriptionLength >= 30
					? 8
					: 0;
	const promptScore =
		promptCount >= 4 ? 20 : promptCount >= 2 ? 14 : promptCount >= 1 ? 8 : 0;
	const keywordScore =
		discoveryKeywordCount >= 4 && triggerKeywordCount >= 2
			? 15
			: keywordTotal >= 6
				? 12
				: keywordTotal >= 3
					? 8
					: keywordTotal >= 1
						? 4
						: 0;
	const categoryScore = result.category ? 5 : 0;
	const toolScore = (() => {
		if (result.connectorType !== "MCP") {
			let score = 8;
			if (result.hasInteractive || result.hasWrites) score += 5;
			if (result.hasFileSearch || result.hasDeepResearch || result.hasSync)
				score += 3;
			return Math.min(20, score);
		}
		const base = toolCount >= 5 ? 10 : toolCount >= 1 ? 6 : 0;
		const coverage =
			toolCount > 0 ? describedTools / Math.max(toolCount, 1) : 0;
		const quality = Math.round(coverage * 10);
		return Math.min(20, base + quality);
	})();
	const visualScore = Math.min(
		20,
		(hasUsableLogo(result.logoUrl, result.systemHints?.svgLogo) ? 8 : 0) +
			(screenshotCount >= 4
				? 12
				: screenshotCount >= 2
					? 8
					: screenshotCount >= 1
						? 5
						: 0),
	);
	const healthScore = (() => {
		switch (result.healthStatus) {
			case "healthy":
				return 10;
			case "degraded":
				return 8;
			case "requires_auth":
				return 6;
			case "blocked":
				return 4;
			case "unknown":
				return 5;
			default:
				return 2;
		}
	})();
	const freshnessScore =
		daysSinceSync === null
			? 4
			: daysSinceSync <= 7
				? 15
				: daysSinceSync <= 30
					? 11
					: daysSinceSync <= 90
						? 7
						: daysSinceSync <= 180
							? 4
							: 2;
	const criteria: DiscoverabilityCriterion[] = [
		{
			label: "Description quality",
			score: descriptionScore,
			max: 20,
		},
		{
			label: "Example prompts",
			score: promptScore,
			max: 20,
		},
		{
			label: "Keyword coverage",
			score: keywordScore,
			max: 15,
		},
		{
			label: "Category clarity",
			score: categoryScore,
			max: 5,
		},
		{
			label: "Tool metadata",
			score: toolScore,
			max: 20,
		},
		{
			label: "Visual assets",
			score: visualScore,
			max: 20,
		},
		{
			label: "Endpoint health",
			score: healthScore,
			max: 10,
		},
		{
			label: "Data freshness",
			score: freshnessScore,
			max: 15,
		},
	];
	const totalScore = criteria.reduce((sum, c) => sum + c.score, 0);
	const totalMax = criteria.reduce((sum, c) => sum + c.max, 0);
	const score = Math.round((totalScore / totalMax) * 100);
	const tips: DiscoverabilityTip[] = [];
	if (descriptionLength < 80) {
		tips.push({
			tip: "Expand the app description to 80-160 chars with clear use-cases so ranking and matching quality improve.",
			priority: descriptionLength === 0 ? "high" : "medium",
		});
	}
	if (promptCount === 0) {
		tips.push({
			tip: "Add at least 2 example prompts. Prompt examples strongly improve app matching and click-through intent.",
			priority: "high",
		});
	} else if (promptCount < 2) {
		tips.push({
			tip: "Add 1-2 more example prompts to cover different user intents.",
			priority: "medium",
		});
	}
	if (keywordTotal < 3) {
		tips.push({
			tip: "Increase keyword coverage (discovery + trigger) to improve retrieval for long-tail queries.",
			priority: keywordTotal === 0 ? "high" : "medium",
		});
	}
	if (!result.category) {
		tips.push({
			tip: "Choose a primary catalog category so visitors and AI agents can route this app into the right browse and recommendation surfaces.",
			priority: "high",
		});
	}
	if (result.connectorType === "MCP" && mcpInventoryCount === 0) {
		tips.push({
			tip:
				result.healthStatus === "healthy" || result.healthStatus === "degraded"
					? "The MCP endpoint is reachable but publishes no listable tools, resources, templates, or prompts. Add at least one public capability to improve agent usefulness."
					: "MCP capabilities are not currently discovered. Fix endpoint/auth handshake to restore tool-level discoverability.",
			priority: "high",
		});
	} else if (result.connectorType === "MCP" && toolCount > 0) {
		if (result.healthStatus === "requires_auth") {
			tips.push({
				tip: "OAuth is required for live MCP verification. Configure scan credentials if the publisher wants Tedix to validate executable tools, not just public manifest metadata.",
				priority: "medium",
			});
		}
		const coverage = describedTools / Math.max(toolCount, 1);
		if (coverage < 0.6) {
			tips.push({
				tip: "Improve MCP tool descriptions. Clear tool descriptions increase tool selection accuracy.",
				priority: "medium",
			});
		}
	}
	if (!hasUsableLogo(result.logoUrl, result.systemHints?.svgLogo)) {
		tips.push({
			tip: "Provide a stable HTTPS logo URL (avoid connectors://) so cards render consistently across clients.",
			priority: "high",
		});
	}
	if (screenshotCount < 2) {
		tips.push({
			tip: "Add at least 2 screenshots that show real workflows to increase confidence and conversion.",
			priority: screenshotCount === 0 ? "high" : "medium",
		});
	}
	if (result.healthStatus === "blocked") {
		tips.push({
			tip: "Endpoint is blocked by anti-bot/WAF from scanner infrastructure. Add allowlisting or alternate endpoint for scans.",
			priority: "high",
		});
	}
	if (result.healthStatus === "unhealthy") {
		tips.push({
			tip: "Endpoint health is failing. Resolve transport/protocol errors to recover visibility and tool extraction.",
			priority: "high",
		});
	}
	if (daysSinceSync !== null && daysSinceSync > 30) {
		tips.push({
			tip: "Metadata is stale (>30 days). Re-run the catalog sync to keep listings current and reliable.",
			priority: "medium",
		});
	}
	const priorityOrder: Record<DiscoverabilityPriority, number> = {
		high: 0,
		medium: 1,
		low: 2,
	};
	const sortedTips = tips
		.sort((a, b) => priorityOrder[a.priority] - priorityOrder[b.priority])
		.slice(0, 6);
	const label: DiscoverabilityLabel =
		score >= 85
			? "Excellent"
			: score >= 70
				? "Good"
				: score >= 50
					? "Fair"
					: "Low";
	return {
		score,
		label,
		criteria,
		tips: sortedTips,
	};
}
