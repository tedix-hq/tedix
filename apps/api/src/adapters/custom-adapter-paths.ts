import { isUnsafePathSegment } from "@tedix/api-contract/schemas/adapter-bindings";

/**
 * Extract a value from an object using a JSONPath-like path
 *
 * Supported path formats:
 * - "field" - Simple property access
 * - "parent.child" - Nested property access
 * - "array[0]" - Array index access
 * - "parent.array[0].field" - Combined access
 *
 * @param obj - Source object to extract from
 * @param path - JSONPath-like path string
 * @returns Extracted value or undefined
 *
 * @example
 * const data = { user: { name: "John", tags: ["a", "b"] } };
 * getByPath(data, "user.name"); // "John"
 * getByPath(data, "user.tags[1]"); // "b"
 */
export function getByPath(obj: unknown, path: string): unknown {
	if (!obj || typeof obj !== "object" || !path) {
		return undefined;
	}

	// Split path by dots and brackets
	// "data.items[0].name" -> ["data", "items", "0", "name"]
	const segments = path
		.replace(/\[(\d+)\]/g, ".$1") // Convert [0] to .0
		.split(".")
		.filter(Boolean);

	let current: unknown = obj;

	for (const segment of segments) {
		if (current === null || current === undefined) {
			return undefined;
		}

		if (typeof current !== "object") {
			return undefined;
		}

		// Handle array index
		if (/^\d+$/.test(segment)) {
			if (!Array.isArray(current)) {
				return undefined;
			}
			current = current[Number.parseInt(segment, 10)];
		} else {
			// Read only own properties so __proto__ or constructor never resolve
			if (isUnsafePathSegment(segment) || !Object.hasOwn(current, segment)) {
				return undefined;
			}
			current = (current as Record<string, unknown>)[segment];
		}
	}

	return current;
}

/**
 * Set a value in an object using a JSONPath-like path
 * Creates intermediate objects/arrays as needed
 *
 * @param obj - Target object to modify
 * @param path - JSONPath-like path string
 * @param value - Value to set
 *
 * @example
 * const data = {};
 * setByPath(data, "price.amount", 99.99);
 * // data = { price: { amount: 99.99 } }
 */
export function setByPath(
	obj: Record<string, unknown>,
	path: string,
	value: unknown,
): void {
	if (!path || value === undefined || value === null) {
		return;
	}

	const segments = path
		.replace(/\[(\d+)\]/g, ".$1")
		.split(".")
		.filter(Boolean);
	if (segments.some(isUnsafePathSegment)) return;
	let current: Record<string, unknown> = obj;

	for (let i = 0; i < segments.length - 1; i++) {
		const segment = segments[i];
		if (segment === undefined) continue;

		const next = current[segment];
		if (next === null || typeof next !== "object") {
			current[segment] = /^\d+$/.test(segments[i + 1] ?? "") ? [] : {};
		}
		current = current[segment] as Record<string, unknown>;
	}

	const lastSegment = segments[segments.length - 1];
	if (lastSegment) {
		current[lastSegment] = value;
	}
}
