import { isUnsafePathSegment } from "@tedix/api-contract/schemas/adapter-bindings";
import {
	type ExtractedItem,
	VERTICAL_FIELD_MAPPINGS,
} from "./field-mapping-schema";

export {
	type ExtractedItem,
	ExtractedItemSchema,
	VERTICAL_FIELD_MAPPINGS,
} from "./field-mapping-schema";

export type MutableNestedRecord = Record<string, unknown>;

/**
 * Auto-map fields from raw Firecrawl item to ExtractedItem
 * Uses vertical-specific field mappings with multi-language support
 *
 * @param rawItem - Raw item from Firecrawl response
 * @param fieldMappings - Optional field mappings (defaults to automotive vertical)
 * @returns Partial<ExtractedItem> with all mapped fields
 */
export function autoMapFields(
	rawItem: Record<string, unknown>,
	fieldMappings?: Record<string, string[]>,
): Partial<ExtractedItem> {
	const result: MutableNestedRecord = {};

	// Use provided mappings or default to automotive vertical
	const mappings = fieldMappings || VERTICAL_FIELD_MAPPINGS.automotive || {};

	// Map all simple fields using the vertical-specific mappings
	for (const [targetField, sourceFields] of Object.entries(mappings)) {
		// Try each source field in order until we find a value
		for (const sourceField of sourceFields) {
			const sourceValue = rawItem[sourceField];

			if (sourceValue === undefined || sourceValue === null) continue;

			// Found a value - set it and break the fallback chain
			setNestedField(result, targetField, sourceValue);
			break; // Stop trying fallbacks once we have a value
		}
	}

	// Handle location field (complex nested object with multiple sources)
	const location = mapLocationField(rawItem);
	if (location) result.location = location;

	// Handle seller field (complex nested object with dealer fallback)
	const seller = mapSellerField(rawItem);
	if (seller) result.seller = seller;

	// Handle features array (keep if present)
	if (Array.isArray(rawItem.features)) {
		result.features = rawItem.features;
	}

	// Add default currency if price exists but no currency
	if (result.price && !result.currency) {
		result.currency = "EUR";
	}

	return result;
}

/**
 * Special handling for nested location fields
 * Location can come from multiple sources (object, top-level fields, postalCode)
 */
function mapLocationField(
	rawItem: Record<string, unknown>,
): ExtractedItem["location"] | undefined {
	let location: ExtractedItem["location"] | undefined;

	// 1. Check if location exists as an object
	if (typeof rawItem.location === "string") {
		location = { address: rawItem.location };
	} else if (rawItem.location && typeof rawItem.location === "object") {
		location = rawItem.location as ExtractedItem["location"];
	}

	// 2. Map top-level location fields into location object
	if (rawItem.zipCode || rawItem.lat || rawItem.lng || rawItem.region) {
		location = location || {};
		if (typeof rawItem.zipCode === "string") location.zipCode = rawItem.zipCode;
		if (typeof rawItem.lat === "number") location.lat = rawItem.lat;
		if (typeof rawItem.lng === "number") location.lng = rawItem.lng;
		if (typeof rawItem.region === "string") location.region = rawItem.region;
	}

	// 3. Current automotive extraction emits postalCode from dealer addresses.
	if (typeof rawItem.postalCode === "string") {
		location = {
			...location,
			zipCode: rawItem.postalCode,
		};
	}

	// 4. Handle city field
	if (typeof rawItem.city === "string") {
		location = {
			...location,
			city: rawItem.city,
		};
	}

	// 5. Handle coordinates object (from travel vertical)
	if (rawItem.coordinates && typeof rawItem.coordinates === "object") {
		const coords = rawItem.coordinates as { lat?: number; lng?: number };
		if (typeof coords.lat === "number" && typeof coords.lng === "number") {
			location = {
				...location,
				lat: coords.lat,
				lng: coords.lng,
			};
		}
	}

	return location;
}

/**
 * Special handling for nested seller fields
 * Seller can come from multiple sources (object, dealer field)
 */
function mapSellerField(
	rawItem: Record<string, unknown>,
): ExtractedItem["seller"] | undefined {
	let seller: ExtractedItem["seller"] | undefined;

	// 1. Check if dealer field exists (automotive vertical)
	if (typeof rawItem.dealer === "string") {
		seller = { name: rawItem.dealer, verified: true }; // Assume dealers are verified
	}

	// 2. Check if seller field exists
	if (typeof rawItem.seller === "string") {
		seller = { name: rawItem.seller };
	} else if (rawItem.seller && typeof rawItem.seller === "object") {
		seller = rawItem.seller as ExtractedItem["seller"];
	}

	return seller;
}

/**
 * Set nested field value (handles paths like "location.city")
 */
function setNestedField(
	obj: MutableNestedRecord,
	path: string,
	value: unknown,
) {
	const parts = path.split(".");
	if (parts.some(isUnsafePathSegment)) return;

	if (parts.length === 1) {
		const key = parts[0];
		if (key) obj[key] = value;
		return;
	}

	let current: MutableNestedRecord = obj;
	for (let i = 0; i < parts.length - 1; i++) {
		const part = parts[i];
		if (!part) continue;
		const next = current[part];
		if (!next || typeof next !== "object") {
			current[part] = {};
		}
		current = current[part] as MutableNestedRecord;
	}
	const lastPart = parts[parts.length - 1];
	if (lastPart) {
		current[lastPart] = value;
	}
}
