import type { RoutingDecisionDetail } from "../schemas/routing-mode";
import type { RoutePicksReport } from "../schemas/runner-throughput";
import { routeLabel } from "./routing-score";

export interface RoutePickRow {
	id: string;
	workItemId: string | null;
	workVersion: number | null;
	fingerprint: string | null;
	detail: Pick<
		RoutingDecisionDetail,
		"chosenKey" | "shadow" | "scoring"
	> | null;
}

/**
 * One pick per routed Work revision: asking again with the same answer is
 * not another pick, and a shadow request is not a pick at all.
 */
function distinctPicks(rows: readonly RoutePickRow[]) {
	const seen = new Set<string>();
	return rows.filter(({ id, workItemId, workVersion, fingerprint, detail }) => {
		if (!detail?.chosenKey || detail.shadow) return false;
		const key = fingerprint
			? `${workItemId}:${workVersion}:${fingerprint}`
			: id;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/** How many picks each route key got. */
export function countRoutePicks(rows: readonly RoutePickRow[]) {
	const counts = new Map<string, number>();
	for (const { detail } of distinctPicks(rows))
		counts.set(detail!.chosenKey!, (counts.get(detail!.chosenKey!) ?? 0) + 1);
	return counts;
}

/**
 * Picks against the menu order. A pick's menu position is where its route
 * stood among the routes that could run, in the runner's order (1 = first).
 */
export function reportRoutePicks(
	rows: readonly RoutePickRow[],
): RoutePicksReport {
	const byMenuPosition: Record<string, number> = {};
	const routes = new Map<
		string,
		{ route: string; picks: number; positions: number; first: number }
	>();
	let decisions = 0;
	let firstInMenu = 0;
	for (const { detail } of distinctPicks(rows)) {
		const choices = detail!.scoring?.choices ?? [];
		const index = choices.findIndex(({ key }) => key === detail!.chosenKey);
		if (index < 0) continue;
		const choice = choices[index]!;
		decisions++;
		if (index === 0) firstInMenu++;
		byMenuPosition[index + 1] = (byMenuPosition[index + 1] ?? 0) + 1;
		const entry = routes.get(choice.key) ?? {
			route: routeLabel(choice),
			picks: 0,
			positions: 0,
			first: 0,
		};
		entry.picks++;
		entry.positions += index + 1;
		if (index === 0) entry.first++;
		routes.set(choice.key, entry);
	}
	return {
		decisions,
		firstInMenu,
		byMenuPosition,
		routes: [...routes.values()]
			.sort((a, b) => b.picks - a.picks || a.route.localeCompare(b.route))
			.slice(0, 16)
			.map(({ route, picks, positions, first }) => ({
				route,
				picks,
				share: Math.round((picks / decisions) * 1000) / 1000,
				meanMenuPosition: Math.round((positions / picks) * 100) / 100,
				firstInMenu: first,
			})),
	};
}
