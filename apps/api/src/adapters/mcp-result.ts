import { isUnsafePathSegment } from "@tedix/api-contract/schemas/adapter-bindings";
import type {
	BadgeVariant,
	StockStatus,
} from "@tedix/api-contract/schemas/common";
import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import type { McpAdapterConfig } from "@tedix/db/schema/adapters";
import { unwrapCallToolResult } from "@tedix/mcp-shared/tool-result";
import { getByPath } from "./mcp-path";
import type { McpToolCallResult } from "./mcp-tool-call";

export function normalizeMcpAdapterResult(
	result: McpToolCallResult,
	itemsPath?: string,
): unknown {
	if (itemsPath && getByPath(result, itemsPath) !== undefined) {
		return result;
	}

	return unwrapCallToolResult(result, "adapter tool");
}

function parsePriceValue(value: unknown): number | null {
	if (typeof value === "number") return value;
	if (typeof value !== "string") return null;
	let cleaned = value.replace(/\s/g, "");
	// With both separators, the last one is decimal: "1,234.56" and
	// "1.234,56" must retain the same amount. Comma-only decimals stay supported.
	if (cleaned.includes(",")) {
		cleaned =
			cleaned.lastIndexOf(".") > cleaned.lastIndexOf(",")
				? cleaned.replace(/,/g, "")
				: cleaned.replace(/\./g, "").replace(",", ".");
	}
	const match = cleaned.match(/-?\d+(\.\d+)?/);
	if (!match) return null;
	const parsed = Number.parseFloat(match[0]);
	return Number.isNaN(parsed) ? null : parsed;
}

function setByPath(
	obj: Record<string, unknown>,
	path: string,
	value: unknown,
): void {
	if (!path || value === undefined || value === null) {
		return;
	}

	const segments = path.split(".").filter(Boolean);
	if (segments.some(isUnsafePathSegment)) return;
	let current: Record<string, unknown> = obj;

	for (let i = 0; i < segments.length - 1; i++) {
		const segment = segments[i];
		if (!segment) continue;

		if (
			!(segment in current) ||
			current[segment] === null ||
			typeof current[segment] !== "object"
		) {
			current[segment] = {};
		}
		current = current[segment] as Record<string, unknown>;
	}

	const lastSegment = segments[segments.length - 1];
	if (lastSegment) {
		current[lastSegment] = value;
	}
}

export function mapMcpSearchResult(
	result: McpToolCallResult,
	config: Pick<McpAdapterConfig, "itemsPath" | "totalPath">,
	fieldMappings: Record<string, string>,
): { items: LayoutItem[]; totalResults: number } {
	const structured = normalizeMcpAdapterResult(result, config.itemsPath);
	const rawItems = extractItems(structured, config.itemsPath);
	const totalResults = extractTotal(
		structured,
		rawItems.length,
		config.totalPath,
	);
	const items = rawItems
		.map((rawItem) => transformToLayoutItem(rawItem, fieldMappings))
		.filter((item): item is LayoutItem => item !== null);
	return { items, totalResults };
}

function extractItems(structured: unknown, itemsPath?: string): unknown[] {
	if (!structured) return [];

	if (Array.isArray(structured)) {
		return structured;
	}

	const root = structured as Record<string, unknown>;
	if (itemsPath) {
		const fromPath = getByPath(root, itemsPath);
		if (Array.isArray(fromPath)) return fromPath;
	}

	const candidates = [
		root.items,
		root.results,
		root.data,
		root.listings,
		root.ads,
	];

	for (const candidate of candidates) {
		if (Array.isArray(candidate)) return candidate as unknown[];
	}

	return [];
}

function extractTotal(
	structured: unknown,
	fallback: number,
	totalPath?: string,
): number {
	if (!structured || typeof structured !== "object") return fallback;
	const root = structured as Record<string, unknown>;

	if (totalPath) {
		const value = getByPath(root, totalPath);
		if (typeof value === "number") return value;
		if (typeof value === "string") return Number(value) || fallback;
	}

	const candidates = [root.totalResults, root.total, root.count];
	for (const candidate of candidates) {
		if (typeof candidate === "number") return candidate;
		if (typeof candidate === "string") {
			const parsed = Number(candidate);
			if (!Number.isNaN(parsed)) return parsed;
		}
	}

	return fallback;
}

function transformToLayoutItem(
	rawItem: unknown,
	fieldMappings: Record<string, string>,
): LayoutItem | null {
	if (!rawItem || typeof rawItem !== "object") {
		return null;
	}

	const raw = rawItem as Record<string, unknown>;
	const result: Record<string, unknown> = {};

	for (const [targetPath, sourcePath] of Object.entries(fieldMappings)) {
		const value = getByPath(raw, sourcePath);
		if (value !== undefined) {
			setByPath(result, targetPath, value);
		}
	}

	if (!result.id) {
		result.id =
			raw.id ?? raw._id ?? raw.productId ?? raw.product_id ?? raw.sku ?? "";
	}

	if (!result.title) {
		result.title =
			raw.title ?? raw.name ?? raw.product_name ?? raw.productName ?? "";
	}

	if (!result.id || !result.title) {
		return null;
	}

	const item: LayoutItem = {
		id: String(result.id),
		title: String(result.title),
	};

	if (result.subtitle) item.subtitle = String(result.subtitle);
	if (result.description) item.description = String(result.description);
	if (result.image) {
		item.image = String(result.image);
	} else {
		const rawImage = raw.image ?? raw.imageUrl ?? raw.image_url;
		if (rawImage) item.image = String(rawImage);
	}
	if (result.url) {
		item.url = String(result.url);
	} else if (raw.url) {
		item.url = String(raw.url);
	}

	if (result.images && Array.isArray(result.images)) {
		item.images = result.images.map((img) => String(img));
	} else if (!result.images) {
		const rawImages = raw.images ?? raw.imageUrls ?? raw.image_urls;
		if (Array.isArray(rawImages)) {
			item.images = rawImages.map((img) => String(img));
		} else if (raw.image || raw.imageUrl || raw.image_url) {
			item.images = [String(raw.image ?? raw.imageUrl ?? raw.image_url)];
		}
	}

	if (result.price && typeof result.price === "object") {
		const priceObj = result.price as Record<string, unknown>;
		if (priceObj.amount !== undefined) {
			item.price = {
				amount: Number(priceObj.amount) || 0,
				currency: String(priceObj.currency ?? "EUR"),
				original: priceObj.original ? Number(priceObj.original) : undefined,
				formatted: priceObj.formatted ? String(priceObj.formatted) : undefined,
			};
		}
	} else if (!result.price) {
		const rawPricing = raw.pricing as Record<string, unknown> | undefined;
		const rawPrice =
			raw.priceEuros ??
			raw.price_euros ??
			raw.price ??
			raw.amount ??
			rawPricing?.value ??
			raw.currentPrice;
		const parsed = parsePriceValue(rawPrice);
		if (parsed !== null) {
			item.price = {
				amount: parsed,
				currency: String(raw.currency ?? raw.priceCurrency ?? "EUR"),
			};
		}
	}

	if (result.rating && typeof result.rating === "object") {
		const ratingObj = result.rating as Record<string, unknown>;
		if (ratingObj.value !== undefined) {
			item.rating = {
				value: Number(ratingObj.value) || 0,
				count: ratingObj.count ? Number(ratingObj.count) : undefined,
				max: ratingObj.max ? Number(ratingObj.max) : 5,
			};
		}
	}

	if (result.badge && typeof result.badge === "object") {
		const badgeObj = result.badge as Record<string, unknown>;
		if (badgeObj.text) {
			item.badge = {
				text: String(badgeObj.text),
				variant: (badgeObj.variant as BadgeVariant) ?? "default",
			};
		}
	}

	if (result.location && typeof result.location === "object") {
		const locObj = result.location as Record<string, unknown>;
		item.location = {
			lat: locObj.lat ? Number(locObj.lat) : undefined,
			lng:
				(locObj.lng ?? locObj.lon)
					? Number(locObj.lng ?? locObj.lon)
					: undefined,
			address: locObj.address ? String(locObj.address) : undefined,
			city: locObj.city ? String(locObj.city) : undefined,
			country: locObj.country ? String(locObj.country) : undefined,
		};
	}

	if (result.seller && typeof result.seller === "object") {
		const sellerObj = result.seller as Record<string, unknown>;
		if (sellerObj.name) {
			item.seller = {
				id: sellerObj.id ? String(sellerObj.id) : undefined,
				name: String(sellerObj.name),
				avatar: sellerObj.avatar ? String(sellerObj.avatar) : undefined,
				verified:
					typeof sellerObj.verified === "boolean"
						? sellerObj.verified
						: undefined,
				rating: sellerObj.rating ? Number(sellerObj.rating) : undefined,
			};
		}
	}

	if (result.features && Array.isArray(result.features)) {
		item.features = result.features
			.filter(
				(f) =>
					typeof f === "object" &&
					f !== null &&
					(f as Record<string, unknown>).label,
			)
			.map((f) => {
				const feature = f as Record<string, unknown>;
				return {
					label: String(feature.label),
					value: String(feature.value ?? ""),
					icon: feature.icon ? String(feature.icon) : undefined,
				};
			});
	}

	if (result.actions && Array.isArray(result.actions)) {
		item.actions = result.actions
			.filter(
				(a) =>
					typeof a === "object" &&
					a !== null &&
					(a as Record<string, unknown>).label,
			)
			.map((a) => {
				const action = a as Record<string, unknown>;
				return {
					label: String(action.label),
					action: String(action.action ?? action.url ?? ""),
					primary: action.primary === true,
					icon: action.icon ? String(action.icon) : undefined,
				};
			});
	}

	if ((!item.actions || item.actions.length === 0) && item.url) {
		item.actions = [
			{
				label: "View",
				action: item.url,
				primary: true,
				icon: "external-link",
			},
		];
	}

	if (result.offers && Array.isArray(result.offers)) {
		item.offers = result.offers
			.filter(
				(o) =>
					typeof o === "object" &&
					o !== null &&
					(o as Record<string, unknown>).merchantName,
			)
			.map((o) => {
				const offer = o as Record<string, unknown>;
				return {
					merchantId: offer.merchantId ? String(offer.merchantId) : undefined,
					merchantName: String(offer.merchantName),
					merchantLogo: offer.merchantLogo
						? String(offer.merchantLogo)
						: undefined,
					price: Number(offer.price) || 0,
					currency: String(offer.currency ?? "EUR"),
					url: offer.url ? String(offer.url) : undefined,
					shippingCost:
						offer.shippingCost !== undefined
							? Number(offer.shippingCost)
							: undefined,
					deliveryDays:
						offer.deliveryDays !== undefined
							? Number(offer.deliveryDays)
							: undefined,
					stockStatus: offer.stockStatus
						? (String(offer.stockStatus) as StockStatus)
						: undefined,
					verified: offer.verified === true,
					paymentMethods: Array.isArray(offer.paymentMethods)
						? offer.paymentMethods.map((pm) => String(pm))
						: undefined,
				};
			});

		if (item.offers.length > 0) {
			item.offerCount = item.offers.length;
		}
	}

	return item;
}
