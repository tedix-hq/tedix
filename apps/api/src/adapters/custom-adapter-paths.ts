import { isUnsafePathSegment } from "@tedix/api-contract/schemas/adapter-bindings";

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
