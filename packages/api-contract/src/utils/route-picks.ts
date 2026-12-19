import type { RoutingDecisionDetail } from "../schemas/routing-mode";
import type { RoutePicksReport } from "../schemas/runner-throughput";
import { routeLabel } from "./routing-allowance";
import { routeShareKey } from "./routing-route";

export interface RoutePickRow {
	id: string;
	workItemId: string | null;
	workVersion: number | null;
	detail:
		| (Pick<RoutingDecisionDetail, "chosenKey" | "shadow" | "scoring"> &
				Partial<Pick<RoutingDecisionDetail, "afterAttemptId">>)
		| null;
}

/**
 * One pick per routed Work revision and retry, newest first: a runner asking
 * again while the Work waits is not another pick, and a shadow request is
 * not a pick at all.
 */
function distinctPicks(rows: readonly RoutePickRow[]) {
	const seen = new Set<string>();
	return rows.filter(({ id, workItemId, workVersion, detail }) => {
		if (!detail?.chosenKey || detail.shadow) return false;
		const key = workItemId
			? `${workItemId}:${workVersion}:${detail.afterAttemptId ?? ""}`
			: id;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/**
 * How many picks each model got, keyed by `routeShareKey`, from picks counted
 * per chosen executor and model. Routes on different providers of one model
 * add up.
 */
export function countModelPicks(
	rows: readonly { tool: string | null; model: string | null; picks: number }[],
) {
	const counts = new Map<string, number>();
	for (const { tool, model, picks } of rows) {
		if (!model && !tool) continue;
		const key = routeShareKey({ tool: tool ?? "", model });
		counts.set(key, (counts.get(key) ?? 0) + picks);
	}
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
