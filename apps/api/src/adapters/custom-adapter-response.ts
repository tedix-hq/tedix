import { ORPCError } from "@orpc/server";
import { XMLParser } from "fast-xml-parser";
import { getByPath } from "@tedix/api-contract/utils/object-path";
import type { CustomAdapterConfig } from "@tedix/db/schema/adapters";
import type {
	BadgeVariant,
	StockStatus,
} from "@tedix/api-contract/schemas/common";
import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import { setByPath } from "./custom-adapter-paths";
import type { FieldMappings } from "./custom";

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

function responseTooLarge() {
	return new ORPCError("BAD_GATEWAY", {
		message: "Custom adapter response exceeds the 5 MiB limit",
	});
}

export async function readCustomAdapterResponseText(
	response: Response,
): Promise<string> {
	const reader = response.body?.getReader();

	try {
		if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
			throw responseTooLarge();
		}
		if (!reader) return "";

		const decoder = new TextDecoder();
		let text = "";
		let size = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return text + decoder.decode();
			size += value.byteLength;
			if (size > MAX_RESPONSE_BYTES) throw responseTooLarge();
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		// An upstream cancellation must not delay or replace the size error.
		if (reader) {
			void reader.cancel().catch(() => {});
			reader.releaseLock();
		}
	}
}

/**
 * Parse response based on configured format
 */
export async function parseResponse(
	response: Response,
	config: CustomAdapterConfig,
): Promise<unknown> {
	const text = await readCustomAdapterResponseText(response);

	if (config.responseFormat === "xml") {
		return new XMLParser({
			ignoreAttributes: false,
			attributeNamePrefix: "@_",
			processEntities: true,
		}).parse(text);
	}

	return JSON.parse(text);
}

/**
 * Extract the raw items array from a parsed search response
 */
export function extractRawItems(
	data: unknown,
	config: CustomAdapterConfig,
): unknown {
	const itemsPath = config.itemsPath ?? "data";
	const found = getByPath(data, itemsPath);
	// XML collapses a single repeated element into an object
	return config.responseFormat === "xml" &&
		found !== null &&
		typeof found === "object" &&
		!Array.isArray(found)
		? [found]
		: found;
}

export function extractSearchTotal(
	data: unknown,
	totalPath: string | undefined,
): number | undefined {
	const total = totalPath ? getByPath(data, totalPath) : undefined;
	return typeof total === "number" && Number.isFinite(total)
		? total
		: undefined;
}

export function extractRawDetailItem(
	data: unknown,
	itemsPath: string | undefined,
): unknown {
	return itemsPath && typeof data === "object" && data !== null
		? getByPath(data, itemsPath)
		: data;
}

export function extractCategories(
	data: unknown,
): Array<{ id: string; name: string; count?: number }> {
	const rawCategories = Array.isArray(data)
		? data
		: (getByPath(data, "data") ?? getByPath(data, "categories"));

	if (!Array.isArray(rawCategories)) {
		return [];
	}

	const categories: Array<{ id: string; name: string; count?: number }> = [];
	for (const rawCategory of rawCategories) {
		if (typeof rawCategory !== "object" || rawCategory === null) continue;

		const category = rawCategory as Record<string, unknown>;
		const id = String(category.id ?? category._id ?? "");
		const name = String(category.name ?? category.title ?? "");
		if (id && name) {
			categories.push({
				id,
				name,
				count: typeof category.count === "number" ? category.count : undefined,
			});
		}
	}
	return categories;
}

/**
 * Transform a raw API response item to LayoutItem format
 * Uses field mappings from D1 configuration
 */
export function transformToLayoutItem(
	rawItem: unknown,
	fieldMappings: FieldMappings,
	source: { name: string; id: string; appId: string },
): LayoutItem | null {
	if (!rawItem || typeof rawItem !== "object") {
		return null;
	}

	const raw = rawItem as Record<string, unknown>;
	const result: Record<string, unknown> = {};

	// Apply field mappings
	for (const [targetPath, sourcePath] of Object.entries(fieldMappings)) {
		const value = getByPath(raw, sourcePath);
		if (value !== undefined) {
			setByPath(result, targetPath, value);
		}
	}

	// Ensure required fields exist
	// If no mapping for id, try common field names
	if (!result.id) {
		result.id =
			raw.id ?? raw._id ?? raw.productId ?? raw.product_id ?? raw.sku ?? "";
	}

	// If no mapping for title, try common field names
	if (!result.title) {
		result.title =
			raw.title ?? raw.name ?? raw.product_name ?? raw.productName ?? "";
	}

	// Validate we have minimum required fields
	if (!result.id || !result.title) {
		return null;
	}

	// Build LayoutItem with sensible defaults for unmapped fields
	const item: LayoutItem = {
		id: String(result.id),
		title: String(result.title),
	};

	// Add optional string fields
	if (result.subtitle) item.subtitle = String(result.subtitle);
	if (result.description) item.description = String(result.description);
	if (result.image) item.image = String(result.image);
	if (result.url) item.url = String(result.url);

	// Handle images array
	if (result.images && Array.isArray(result.images)) {
		item.images = result.images.map((img) => String(img));
	} else if (!result.images && result.image) {
		// If we have a single image but no images array, also check raw
		const rawImages = raw.images ?? raw.imageUrls ?? raw.image_urls;
		if (Array.isArray(rawImages)) {
			item.images = rawImages.map((img) => String(img));
		}
	}

	// Handle price object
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
		// Try to extract price from common raw field names
		const rawPricing = raw.pricing as Record<string, unknown> | undefined;
		const rawPrice =
			raw.price ?? raw.amount ?? rawPricing?.value ?? raw.currentPrice;
		if (typeof rawPrice === "number" || typeof rawPrice === "string") {
			item.price = {
				amount: Number(rawPrice) || 0,
				currency: String(raw.currency ?? raw.priceCurrency ?? "EUR"),
			};
		}
	}

	// Handle rating object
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

	// Handle badge object
	if (result.badge && typeof result.badge === "object") {
		const badgeObj = result.badge as Record<string, unknown>;
		if (badgeObj.text) {
			item.badge = {
				text: String(badgeObj.text),
				variant: (badgeObj.variant as BadgeVariant) ?? "default",
			};
		}
	}

	// Handle location object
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

	// Handle seller object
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

	// Handle features array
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

	// Handle actions array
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

	// Build default action if none provided and we have a URL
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

	// Handle offers array (for price comparison)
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

	// Handle shipping object
	if (result.shipping && typeof result.shipping === "object") {
		const shipObj = result.shipping as Record<string, unknown>;
		item.shipping = {
			cost: shipObj.cost !== undefined ? Number(shipObj.cost) : undefined,
			free: shipObj.free === true || shipObj.cost === 0,
			currency: shipObj.currency ? String(shipObj.currency) : undefined,
			minDays: shipObj.minDays ? Number(shipObj.minDays) : undefined,
			maxDays: shipObj.maxDays ? Number(shipObj.maxDays) : undefined,
			method: shipObj.method ? String(shipObj.method) : undefined,
		};
	}

	// Handle stock object
	if (result.stock && typeof result.stock === "object") {
		const stockObj = result.stock as Record<string, unknown>;
		item.stock = {
			status: (stockObj.status as StockStatus) ?? "unknown",
			quantity: stockObj.quantity ? Number(stockObj.quantity) : undefined,
			lowStockThreshold: stockObj.lowStockThreshold
				? Number(stockObj.lowStockThreshold)
				: undefined,
		};
	}

	// Handle savings object
	if (result.savings && typeof result.savings === "object") {
		const savingsObj = result.savings as Record<string, unknown>;
		if (
			savingsObj.amount !== undefined &&
			savingsObj.originalPrice !== undefined
		) {
			item.savings = {
				amount: Number(savingsObj.amount) || 0,
				percentage: Number(savingsObj.percentage) || 0,
				originalPrice: Number(savingsObj.originalPrice) || 0,
			};
		}
	}

	const metadata = result.metadata;
	item.metadata = {
		...(metadata && typeof metadata === "object" ? metadata : {}),
		source: source.name,
		adapterId: source.id,
		appId: source.appId,
	};

	return item;
}
