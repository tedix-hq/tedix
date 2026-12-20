import { formatNumber } from "@/lib/format";
import { formatDateTime } from "@/lib/time";

export const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** `2026-11-28` as a short day label (`Nov 28`); other categories pass through. */
export function formatCategoryLabel(raw: string, long = false): string {
	if (!ISO_DAY.test(raw)) return raw;
	const date = new Date(`${raw}T00:00:00Z`);
	if (Number.isNaN(date.getTime())) return raw;
	return formatDateTime(
		date,
		long
			? {
					weekday: "short",
					month: "short",
					day: "numeric",
					year: "numeric",
					timeZone: "UTC",
				}
			: { month: "short", day: "numeric", timeZone: "UTC" },
	);
}

function niceStep(raw: number): number {
	const magnitude = 10 ** Math.floor(Math.log10(raw));
	const normalized = raw / magnitude;
	const nice =
		normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
	return nice * magnitude;
}

/**
 * Y-axis ticks on round steps (1, 2, 5, 10, …). Whole-number series never get
 * fractional ticks: a max of 4 or less counts up by one.
 */
export function axisTicks(
	min: number,
	max: number,
	integers: boolean,
): number[] {
	const low = min;
	const high = max === min ? min + 1 : max;
	if (integers && high - low <= 4) {
		const ticks: number[] = [];
		for (let v = Math.floor(low); v <= Math.ceil(high); v++) ticks.push(v);
		return ticks;
	}
	let step = niceStep((high - low) / 4);
	if (integers) step = Math.max(1, step);
	const decimals = Math.max(0, -Math.floor(Math.log10(step)));
	const start = Math.floor(low / step) * step;
	const end = Math.ceil(high / step) * step;
	const ticks: number[] = [];
	for (let v = start; v <= end + step / 2; v += step)
		ticks.push(Math.round(v * 10 ** decimals) / 10 ** decimals);
	return ticks;
}

export function formatChartNumber(value: number): string {
	return formatNumber(value, {
		maximumFractionDigits: 2,
		notation: Math.abs(value) >= 10_000 ? "compact" : "standard",
	});
}
