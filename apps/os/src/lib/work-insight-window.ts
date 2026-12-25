import { startOfToday } from "@/lib/time";
import type { WorkHomeSearch } from "@/lib/work-home-search";

const day = 86400000;
export function insightWindow(
	search: WorkHomeSearch,
	now: number,
	previous?: number,
) {
	const period = search.period ?? "24h";
	if (period === "visit" && !previous) return null;
	let end = now,
		start = period === "visit" && previous ? previous : now - day;
	if (period === "today") start = Date.parse(startOfToday(new Date(now)));
	if (period === "yesterday") {
		end = Date.parse(startOfToday(new Date(now)));
		start = Date.parse(startOfToday(new Date(end - 1)));
	}
	if (period === "7d" || period === "30d")
		start = now - (period === "7d" ? 7 : 30) * day;
	if (period === "custom") {
		start = Date.parse(search.from + "T00:00:00Z");
		end = Date.parse(search.until + "T00:00:00Z") + day;
	}
	if (!(start < end && end - start <= 32 * day)) return null;
	return {
		from: new Date(start).toISOString(),
		until: new Date(end).toISOString(),
	};
}
