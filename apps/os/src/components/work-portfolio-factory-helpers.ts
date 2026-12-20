import type { FactoryScoreboardEntry } from "@tedix/api-contract/contracts/projects";
import type { BadgeVariant } from "@/components/kumo/badge";
import { factoryHref } from "@/lib/work-display";

export type FactoryGroup = {
	tedi: string;
	factories: FactoryScoreboardEntry[];
};

/** Factories grouped by tedi, in the server's order. */
export function groupFactories(
	rows: readonly FactoryScoreboardEntry[],
): FactoryGroup[] {
	const groups = new Map<string, FactoryScoreboardEntry[]>();
	for (const row of rows) {
		const tedi = row.tediName ?? "No tedi";
		groups.set(tedi, [...(groups.get(tedi) ?? []), row]);
	}
	return [...groups].map(([tedi, factories]) => ({ tedi, factories }));
}

/** A published Template nobody ran this week is a template, not a factory. */
export function isIdleTemplate(row: FactoryScoreboardEntry): boolean {
	return row.kind === "blueprint" && row.runs === 0;
}

export function resultHref(
	result: NonNullable<FactoryScoreboardEntry["lastResult"]>,
) {
	return result.kind === "output"
		? `/outputs/${result.id}`
		: `/work/items/${result.id}`;
}

type FactoryVerdict = NonNullable<FactoryScoreboardEntry["verdict"]>;

const VERDICT_BADGES: Record<
	FactoryVerdict,
	{ label: string; variant: BadgeVariant }
> = {
	healthy: { label: "Healthy", variant: "success" },
	idle: { label: "Idle", variant: "warning" },
	failing: { label: "Failing", variant: "error" },
	not_firing: { label: "Not firing", variant: "error" },
	paused: { label: "Paused", variant: "outline" },
	pending: { label: "Waiting for a run", variant: "secondary" },
};

/**
 * A loop shows the inspect_factory_health verdict, the same one the CLI and
 * MCP report. A Template has no verdict, so it keeps the scoreboard's own
 * idle flag.
 */
export function factoryStatus(
	row: FactoryScoreboardEntry,
): { label: string; variant: BadgeVariant } | null {
	if (row.verdict) return VERDICT_BADGES[row.verdict];
	if (row.paused) return VERDICT_BADGES.paused;
	if (row.idle) return VERDICT_BADGES.idle;
	return null;
}

export function isBroken(row: FactoryScoreboardEntry): boolean {
	return row.verdict === "failing" || row.verdict === "not_firing";
}

export function factoryFailureHref(row: FactoryScoreboardEntry): string {
	const runId = row.verdictReason?.match(
		/\bRun ([0-9a-f]{8}-[0-9a-f-]{27})\b/i,
	)?.[1];
	return runId ? `/work/runs/${runId}` : factoryHref(row);
}

export type FactoryStatusFilter = "all" | "problems" | "failing" | "not_firing";

export function factoryStatusFilterOptions(
	rows: readonly FactoryScoreboardEntry[],
): { value: FactoryStatusFilter; label: string }[] {
	const failing = rows.filter((row) => row.verdict === "failing").length;
	const notFiring = rows.filter((row) => row.verdict === "not_firing").length;
	if (!failing && !notFiring) return [];
	const options: { value: FactoryStatusFilter; label: string }[] = [
		{ value: "all", label: "All" },
	];
	if (failing && notFiring) {
		options.push({
			value: "problems",
			label: `Needs attention (${failing + notFiring})`,
		});
	}
	if (failing) {
		options.push({ value: "failing", label: `Failing (${failing})` });
	}
	if (notFiring) {
		options.push({
			value: "not_firing",
			label: `Not firing (${notFiring})`,
		});
	}
	return options;
}

export function filterFactoriesByStatus(
	rows: readonly FactoryScoreboardEntry[],
	filter: FactoryStatusFilter,
): FactoryScoreboardEntry[] {
	switch (filter) {
		case "problems":
			return rows.filter(isBroken);
		case "failing":
			return rows.filter((row) => row.verdict === "failing");
		case "not_firing":
			return rows.filter((row) => row.verdict === "not_firing");
		default:
			return [...rows];
	}
}
