import { getEnabledAdapters } from "@tedix/db/queries/adapters";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

export async function readListingAdapters(
	db: BaseContext["db"],
	appId: string,
	organizationId: string,
) {
	const app = await getAppByIdForOrganization(db, appId, organizationId);
	if (!app) {
		throw createError(
			ErrorCodes.NOT_FOUND,
			`App not found with UUID: ${appId}. Use app UUID, not slug.`,
		);
	}

	const adapters = await getEnabledAdapters(db, app.id);

	return {
		data: adapters.map((a) => ({
			id: a.id,
			name: a.name,
			displayName: a.displayName,
			type: a.adapterType,
			enabled: a.enabled ?? false,
			priority: a.priority ?? 0,
			verticals: a.verticals,
			hasConfig: !!a.config,
		})),
		appSlug: app.slug,
	};
}

export function readListingMarkets() {
	const markets = [
		{ code: "DE", name: "Germany", currency: "EUR" },
		{ code: "SE", name: "Sweden", currency: "SEK" },
		{ code: "DK", name: "Denmark", currency: "DKK" },
		{ code: "NO", name: "Norway", currency: "NOK" },
		{ code: "FI", name: "Finland", currency: "EUR" },
		{ code: "UK", name: "United Kingdom", currency: "GBP" },
		{ code: "FR", name: "France", currency: "EUR" },
		{ code: "AT", name: "Austria", currency: "EUR" },
		{ code: "US", name: "United States", currency: "USD" },
		{ code: "IE", name: "Ireland", currency: "EUR" },
		{ code: "ES", name: "Spain", currency: "EUR" },
		{ code: "IT", name: "Italy", currency: "EUR" },
		{ code: "NL", name: "Netherlands", currency: "EUR" },
	];

	const sortOptions = [
		"relevance",
		"price_asc",
		"price_desc",
		"popularity",
		"rating",
		"name",
		"trending",
		"hot",
	].map((opt) => ({
		value: opt,
		label: opt
			.split("_")
			.map((w) => w.charAt(0).toUpperCase() + w.slice(1))
			.join(" "),
	}));

	return { markets, sortOptions };
}
