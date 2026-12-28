import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import { getByPath, setByPath } from "@tedix/api-contract/utils/object-path";
import type { InternalAdapterConfig } from "@tedix/db/schema/adapters";
import type { SearchOptions } from "./base";

const DEFAULT_LIMIT = 20;

export type FieldMappings = Record<string, string>;

export function buildSearchParams(
	config: InternalAdapterConfig,
	query: string,
	options: SearchOptions,
): Record<string, unknown> {
	const params: Record<string, unknown> = {
		...config.staticParams,
	};
	const paramMap = config.paramMap ?? {};
	const setParam = (key: string, value: unknown) => {
		if (value === undefined || value === null) return;
		const mappedKey = paramMap[key] ?? key;
		params[mappedKey] = value;
	};

	setParam("query", query);
	setParam("q", query);
	setParam("limit", options.limit ?? config.limit ?? DEFAULT_LIMIT);
	setParam("offset", options.offset);
	setParam("country", options.country);
	setParam("minPrice", options.minPrice);
	setParam("maxPrice", options.maxPrice);
	setParam("sort", options.sort);
	setParam("category", options.category);
	setParam("brand", options.brand);
	setParam("inStock", options.inStock);
	setParam("queries", options.queries);
	setParam("includeOffers", options.includeOffers);

	return params;
}

export function transformToLayoutItem(
	rawItem: unknown,
	index: number,
	adapterId: string,
	fieldMappings: FieldMappings,
): LayoutItem | null {
	if (!rawItem || typeof rawItem !== "object") return null;
	const raw = rawItem as Record<string, unknown>;

	if (Object.keys(fieldMappings).length === 0) {
		const directId = raw.id ?? raw._id ?? raw.slug ?? `${adapterId}-${index}`;
		const directTitle = raw.title ?? raw.name ?? raw.label ?? null;
		if (!directTitle) return null;
		const item: LayoutItem = {
			id: String(directId),
			title: String(directTitle),
		};
		if (raw.subtitle) item.subtitle = String(raw.subtitle);
		if (raw.description) item.description = String(raw.description);
		if (raw.image) item.image = String(raw.image);
		if (raw.url) item.url = String(raw.url);
		return item;
	}

	const mapped: Record<string, unknown> = {};
	for (const [targetPath, sourcePath] of Object.entries(fieldMappings)) {
		const value = getByPath(raw, sourcePath);
		if (value !== undefined) {
			setByPath(mapped, targetPath, value);
		}
	}

	const id = mapped.id ?? raw.id ?? raw._id ?? `${adapterId}-${index}`;
	const title = mapped.title ?? raw.title ?? raw.name ?? null;
	if (!title) return null;

	const item: LayoutItem = {
		id: String(id),
		title: String(title),
	};
	if (mapped.subtitle) item.subtitle = String(mapped.subtitle);
	if (mapped.description) item.description = String(mapped.description);
	if (mapped.image) item.image = String(mapped.image);
	if (mapped.url) item.url = String(mapped.url);

	const price = mapped.price as Record<string, unknown> | undefined;
	if (price && typeof price === "object" && price.amount !== undefined) {
		item.price = {
			amount: Number(price.amount) || 0,
			currency: String(price.currency ?? "EUR"),
			original:
				price.original !== undefined ? Number(price.original) : undefined,
			formatted:
				price.formatted !== undefined ? String(price.formatted) : undefined,
		};
	}

	return item;
}
