import type { RoutingRouteRef } from "@tedix/api-contract/schemas/routing-profile";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	executorName,
	policyExecutors,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";
import { defaultRoutingPolicy } from "./lane-routing-defaults";
import type { BudgetSnapshot, ExecutorBudgets } from "./scheduler-budget";
import { describeUsage, nearUsageLimit } from "./scheduler-usage";
import { stripControlChars } from "./terminal";

/**
 * Each tool's availability as this Mac's runners last saw it, from the
 * back-off they record for native setup failures and usage limits.
 */
export function toolAvailability(
	env: NodeJS.ProcessEnv = process.env,
	now = Date.now(),
	directory?: { root: string; single: boolean },
	policy: RoutingPolicy = defaultRoutingPolicy,
) {
	const root =
		directory?.root ??
		join(env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"), "dispatchers");
	const until: Partial<Record<LocalExecutor, number>> = {};
	const snapshots: Partial<Record<LocalExecutor, BudgetSnapshot>> = {};
	const blocked: Partial<Record<LocalExecutor, BudgetSnapshot>> = {};
	let names: string[] = [];
	try {
		names = directory?.single ? [""] : readdirSync(root);
	} catch {}
	for (const name of names) {
		try {
			const budgets = JSON.parse(
				readFileSync(join(root, name, "budgets.state"), "utf8"),
			) as ExecutorBudgets;
			for (const executor of policyExecutors(policy)) {
				const snapshot = budgets[executor];
				const end = snapshot?.backoffUntil ?? 0;
				if (end > now && end > (until[executor] ?? 0)) {
					until[executor] = end;
					blocked[executor] = snapshot;
				}
				if (
					snapshot &&
					(snapshot.observedAt ?? 0) > (snapshots[executor]?.observedAt ?? -1)
				)
					snapshots[executor] = snapshot;
			}
		} catch {}
	}
	return policyExecutors(policy).map((executor) => {
		const end = until[executor];
		const usage = describeUsage(snapshots[executor]);
		const eta = end ? new Date(end).toISOString() : null;
		return {
			executor,
			available: !end,
			until: eta,
			description: end
				? `${executorName(executor, policy)}: ${blocked[executor]?.backoffKind === "preparation" ? "could not start a task, trying again at" : blocked[executor]?.backoffKind === "auth" ? "provider sign-in needed, retrying at" : "out of credits or at its usage limit, back at"} ${eta}`
				: `${executorName(executor, policy)}: available`,
			usage: usage || undefined,
			nearLimit: nearUsageLimit(snapshots[executor]),
		};
	});
}

/** Resolve the user's explicit routing file selection. */
export function routingConfigPath(
	args: string[],
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const at = args.findIndex(
		(arg) => arg === "--placement-config" || arg === "--routing-config",
	);
	if (at >= 0 && args[at + 1]) return resolve(args[at + 1]!);
	if (env.TEDIX_LANE_ROUTING_CONFIG)
		return resolve(env.TEDIX_LANE_ROUTING_CONFIG);
	return undefined;
}

export function routingProfileRouteName(route: RoutingRouteRef | null): string {
	return route
		? stripControlChars(
				[route.tool, route.model ?? "any model", route.effort ?? "any effort"]
					.join(" · ")
					.replace(/\s+/g, " "),
			)
		: "None (first offered route)";
}
