export function contentSourceItemLimit(maxItems: unknown): number {
	return typeof maxItems === "number" && Number.isInteger(maxItems)
		? Math.min(200, Math.max(1, maxItems))
		: 100;
}

export function filterContentSourceUrls(
	urls: string[],
	config: Record<string, unknown> | null,
): string[] {
	let filtered = urls;

	const includePaths = config?.includePaths as string[] | undefined;
	if (includePaths?.length) {
		filtered = filtered.filter((url) => {
			try {
				const path = new URL(url).pathname;
				return includePaths.some((p) => path.includes(p));
			} catch {
				return false;
			}
		});
	}

	const excludePaths = config?.excludePaths as string[] | undefined;
	if (excludePaths?.length) {
		filtered = filtered.filter((url) => {
			try {
				const path = new URL(url).pathname;
				return !excludePaths.some((p) => path.includes(p));
			} catch {
				return true;
			}
		});
	}

	return filtered.slice(0, contentSourceItemLimit(config?.maxItems));
}
