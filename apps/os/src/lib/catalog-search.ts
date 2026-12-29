import type { ListCatalogAppsInput } from "@tedix/api-contract/schemas/catalog-apps";

export const CATALOG_PAGE_SIZE = 30;

/** Mail, then calendar, documents and chat, matched against an app's name. */
const EVERYDAY_APP_NAMES = [
	/mail\b|\boutlook$/i,
	/\bcalendar\b/i,
	/\b(docs|documents|drive|sheets|onedrive|notion)\b/i,
	/\b(chat|slack|teams)\b/i,
];

/** Everyday apps first; every other app keeps the order it arrived in. */
export function everydayAppsFirst<T extends { name: string }>(apps: T[]): T[] {
	const rank = ({ name }: T) => {
		const index = EVERYDAY_APP_NAMES.findIndex((kind) => kind.test(name));
		return index < 0 ? EVERYDAY_APP_NAMES.length : index;
	};
	return apps.toSorted((a, b) => rank(a) - rank(b));
}

export interface CatalogRouteSearch {
	noSignIn?: true;
	search?: string;
	category?: string;
	connectorType?: "MCP" | "SERVICE" | "FIRST_PARTY_ECOSYSTEM" | "NATIVE";
	sortBy?: "sourceCreatedAt" | "updatedAt" | "lastSyncedAt" | "name";
	healthStatus?:
		| "healthy"
		| "degraded"
		| "unhealthy"
		| "requires_auth"
		| "blocked"
		| "unsupported"
		| "unknown";
	offset: number;
}

export function catalogListInput(
	search: CatalogRouteSearch,
): ListCatalogAppsInput {
	return {
		limit: CATALOG_PAGE_SIZE,
		offset: search.offset,
		noSignIn: search.noSignIn,
		search: search.search || undefined,
		category: search.category || undefined,
		connectorType: search.connectorType,
		sortBy: search.sortBy,
		healthStatus: search.healthStatus,
	};
}

const CATEGORY_LABELS: Record<string, string> = {
	PRODUCTIVITY: "Productivity",
	DEVELOPER_TOOLS: "Developer Tools",
	LIFESTYLE: "Lifestyle",
	FINANCE: "Finance",
	TRAVEL: "Travel",
	DESIGN: "Design",
	EDUCATION: "Education",
	ENTERTAINMENT: "Entertainment",
	SOCIAL: "Social",
	BUSINESS: "Business",
	HEALTH: "Health",
	NEWS: "News",
	SHOPPING: "Shopping",
	UTILITIES: "Utilities",
	COLLABORATION: "Collaboration",
	FOOD: "Food",
	BUSINESS_AND_ANALYTICS: "Business & Analytics",
	MESSAGING_AND_SOCIAL: "Messaging & Social",
};

export function catalogCategoryLabel(category: string | null): string {
	if (!category) return "Uncategorized";
	return CATEGORY_LABELS[category] ?? category;
}
