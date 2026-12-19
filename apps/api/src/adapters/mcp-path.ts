export function getByPath(obj: unknown, path: string): unknown {
	if (!obj || typeof obj !== "object" || !path) {
		return undefined;
	}

	const segments = path
		.replace(/\[(\d+)\]/g, ".$1")
		.split(".")
		.filter(Boolean);

	let current: unknown = obj;

	for (const segment of segments) {
		if (current === null || typeof current !== "object") {
			return undefined;
		}

		if (/^\d+$/.test(segment)) {
			if (!Array.isArray(current)) {
				return undefined;
			}
			current = current[Number.parseInt(segment, 10)];
		} else {
			current = (current as Record<string, unknown>)[segment];
		}
	}

	return current;
}
