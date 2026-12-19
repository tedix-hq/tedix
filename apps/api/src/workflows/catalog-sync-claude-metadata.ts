import type { SyncCatalogAppInput } from "@tedix/db/queries/catalog/sync-input";
import type {
	AuthType,
	ConnectorType,
	DeveloperType,
	ReviewStatus,
	Source,
} from "@tedix/db/schema/catalog";
import type {
	RawClaudeEntry,
	RawClaudeServerEntry,
} from "./catalog-sync-formats";

export function transformClaudeEntry(
	entry: RawClaudeEntry,
): SyncCatalogAppInput {
	const manifest = entry.manifest;

	// Try to extract MCP endpoint URL from server config
	let baseUrl: string | null = null;
	if (manifest.server?.transport) {
		const httpTransport = manifest.server.transport.find(
			(t) => t.type === "streamable-http" || t.type === "sse",
		);
		if (httpTransport?.url) {
			baseUrl = httpTransport.url;
		}
	}

	return {
		source: "claude" as Source,
		sourceAppId: entry.id,
		name: manifest.display_name || manifest.name,
		description: manifest.description || null,
		baseUrl,
		connectorType: "MCP" as ConnectorType,
		developerType: entry.is_allowlisted
			? ("TRUSTED_PARTNER" as DeveloperType)
			: ("THIRD_PARTY" as DeveloperType),
		developer: manifest.author?.name || null,
		website: manifest.homepage || manifest.author?.url || null,
		privacyPolicy: manifest.privacy_policies?.[0] || null,
		logoUrl: entry.icon_url,
		hasWrites: false, // Claude doesn't provide this
		hasInteractive: false,
		reviewStatus: entry.is_allowlisted
			? ("RELEASED" as ReviewStatus)
			: ("PENDING" as ReviewStatus),
		// Omit rawData to avoid D1 size limits
		rawData: null,
	};
}

/**
 * Resolve a usable logo URL for Claude registry entries.
 * The registry iconUrl is often a website URL or MCP endpoint, not an image.
 * Falls back to Google favicon service for the author's domain.
 */
function resolveClaudeLogo(
	iconUrl?: string,
	authorUrl?: string,
): string | null {
	// Check if iconUrl is an actual image (SVG, PNG, ICO, etc.)
	if (iconUrl) {
		const lower = iconUrl.toLowerCase();
		const imageExts = [
			".svg",
			".png",
			".jpg",
			".jpeg",
			".ico",
			".webp",
			".gif",
		];
		const isImage = imageExts.some(
			(ext) => lower.endsWith(ext) || lower.includes(`${ext}?`),
		);
		const isDataUri = lower.startsWith("data:image/");
		if (isImage || isDataUri) return iconUrl;
	}
	// Fallback: use Google's favicon API from the author's website
	const domain = authorUrl || iconUrl;
	if (domain) {
		try {
			const url = new URL(
				domain.startsWith("http") ? domain : `https://${domain}`,
			);
			return `https://www.google.com/s2/favicons?domain=${url.hostname}&sz=128`;
		} catch {
			// invalid URL
		}
	}
	return null;
}

/**
 * Transform Claude server entry (registry format) to common format
 * Note: rawData is omitted to avoid D1 SQLITE_TOOBIG errors
 */
export function transformClaudeServerEntry(
	entry: RawClaudeServerEntry,
): SyncCatalogAppInput {
	const registry = entry._meta?.["com.anthropic.api/mcp-registry"];
	const official = entry._meta?.["io.modelcontextprotocol.registry/official"];

	let baseUrl: string | null = null;
	if (entry.server?.remotes) {
		const httpRemote = entry.server.remotes.find(
			(r) => r.type === "streamable-http" || r.type === "sse",
		);
		if (httpRemote?.url) {
			baseUrl = httpRemote.url;
		}
	}

	const sourceAppId =
		registry?.uuid || entry.server?.name || registry?.url || baseUrl;
	if (!sourceAppId) {
		// Without a stable id, every such entry would upsert onto one row.
		throw new Error("Claude registry server has no uuid, name, or URL");
	}

	const name =
		registry?.displayName ||
		entry.server?.title ||
		entry.server?.name ||
		"Unknown Server";

	const description = registry?.oneLiner || entry.server?.description || null;

	const isOfficial = official?.status === "active";

	// Map permissions to write capability
	const hasWrites = registry?.permissions
		? registry.permissions.toLowerCase().includes("write")
		: false;

	return {
		source: "claude" as Source,
		sourceAppId,
		name,
		description,
		baseUrl,
		connectorType: "MCP" as ConnectorType,
		developerType: isOfficial
			? ("TRUSTED_PARTNER" as DeveloperType)
			: ("THIRD_PARTY" as DeveloperType),
		developer: registry?.author?.name || null,
		website: registry?.author?.url || registry?.url || null,
		privacyPolicy: registry?.privacyPolicy || null,
		logoUrl:
			resolveClaudeLogo(registry?.iconUrl, registry?.author?.url) || null,
		hasWrites,
		hasInteractive: false,
		authRequired: registry?.isAuthless !== true,
		authTypes: registry?.isAuthless === true ? ["NONE" as AuthType] : null,
		categories: registry?.useCases || null,
		seoDescription: entry.server?.description || null,
		version: entry.server?.version || null,
		storeUrl: registry?.directoryUrl || null,
		// Prefer added_at (clean ISO date), fall back to createdOn/publishedAt (may be JS .toString() format)
		sourceCreatedAt:
			registry?.added_at ||
			registry?.createdOn ||
			official?.publishedAt ||
			null,
		// Documentation & support
		documentationUrl: registry?.documentation || null,
		supportUrl: registry?.support || null,
		// Per-store scoring
		popularityScore: registry?.popularityScore ?? null,
		trendingScore: registry?.trendingScore ?? null,
		rank: registry?.rank ?? null,
		worksWith: registry?.worksWith ?? null,
		reviewStatus: isOfficial
			? ("RELEASED" as ReviewStatus)
			: ("PENDING" as ReviewStatus),
		// Rich content from Claude registry
		richContent: {
			htmlDescription: registry?.htmlContent || null,
			heroVideoId: registry?.heroVideoId || null,
			heroVideoPreviewLink: registry?.heroVideoPreviewLink || null,
			installCommand: registry?.claudeCodeCopyText || null,
			serverLabel: registry?.serverLabel || null,
			publishedAt: registry?.publishedOn || null,
			sourceUpdatedAt: registry?.updatedOn || null,
		},
		rawData: null,
	};
}
