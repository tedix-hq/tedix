import { isUnsafePathSegment } from "../schemas/adapter-bindings";

/**
 * Read `parent.array[0].field` from a parsed JSON value. A numeric segment only
 * indexes an array, and only own properties are read, so `__proto__` or
 * `constructor` never resolve. Anything missing is `undefined`.
 */
export function getByPath(obj: unknown, path: string): unknown {
	if (!obj || typeof obj !== "object" || !path) return undefined;
	const segments = path
		.replace(/\[(\d+)\]/g, ".$1")
		.split(".")
		.filter(Boolean);

	let current: unknown = obj;
	for (const segment of segments) {
		if (current === null || typeof current !== "object") return undefined;
		if (/^\d+$/.test(segment)) {
			if (!Array.isArray(current)) return undefined;
			current = current[Number.parseInt(segment, 10)];
		} else {
			if (isUnsafePathSegment(segment) || !Object.hasOwn(current, segment)) {
				return undefined;
			}
			current = (current as Record<string, unknown>)[segment];
		}
	}
	return current;
}

/**
 * Write `value` at a dotted path, creating plain objects on the way. Brackets
 * are part of the key here. A null or undefined value, or a path that could
 * reach a prototype, writes nothing.
 */
export function setByPath(
	obj: Record<string, unknown>,
	path: string,
	value: unknown,
): void {
	if (!path || value === undefined || value === null) return;
	const segments = path.split(".").filter(Boolean);
	if (segments.some(isUnsafePathSegment)) return;
	const lastSegment = segments.pop();
	if (!lastSegment) return;

	let current = obj;
	for (const segment of segments) {
		if (
			!(segment in current) ||
			current[segment] === null ||
			typeof current[segment] !== "object"
		) {
			current[segment] = {};
		}
		current = current[segment] as Record<string, unknown>;
	}
	current[lastSegment] = value;
}
