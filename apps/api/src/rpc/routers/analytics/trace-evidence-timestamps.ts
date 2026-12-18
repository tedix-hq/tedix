export function timestampMs(
	value: Date | number | string | null | undefined,
): number | null {
	if (value == null) return null;
	if (value instanceof Date) return value.getTime();
	if (typeof value === "number") {
		return new Date(value < 10_000_000_000 ? value * 1000 : value).getTime();
	}
	const numeric = Number(value);
	if (Number.isFinite(numeric)) {
		return new Date(
			numeric < 10_000_000_000 ? numeric * 1000 : numeric,
		).getTime();
	}
	const parsed = new Date(value).getTime();
	return Number.isFinite(parsed) ? parsed : null;
}

export function latestIso(
	current: string | null,
	candidate: Date | number | string | null | undefined,
): string | null {
	const candidateMs = timestampMs(candidate);
	if (candidateMs == null) return current;
	const currentMs = timestampMs(current);
	if (currentMs != null && currentMs >= candidateMs) return current;
	return new Date(candidateMs).toISOString();
}
