import { call } from "@orpc/server";
import type { Objective } from "@tedix/api-contract/contracts/tedi-objectives";
import { AppRuntimeGoalReadSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";

const QUARTER_BOUNDS = [
	["01-01", "03-31"],
	["04-01", "06-30"],
	["07-01", "09-30"],
	["10-01", "12-31"],
] as const;

function projectQuarterGoal(
	{ id, title, metric }: Pick<Objective, "id" | "title" | "metric">,
	quarter: string,
) {
	const [start, end] = QUARTER_BOUNDS[Number(quarter.at(-1)) - 1]!;
	const year = quarter.slice(0, 4);
	const from = `${year}-${start}`;
	const through = `${year}-${end}`;
	const plan = metric?.plan;
	const reading =
		metric?.readings.reduce<(typeof metric.readings)[number] | null>(
			(latest, entry) =>
				entry.date >= from &&
				entry.date <= through &&
				(!latest || entry.date > latest.date)
					? entry
					: latest,
			null,
		) ?? null;
	return {
		id,
		title,
		revision: metric?.revision ?? null,
		target: plan
			? { value: plan.target, unit: plan.unit, date: plan.targetDate }
			: null,
		actual: reading,
		result:
			plan && reading
				? (
						plan.target < plan.baseline
							? reading.value <= plan.target
							: reading.value >= plan.target
					)
					? ("met" as const)
					: ("missed" as const)
				: null,
	};
}

export async function readWorkspaceAppGoals(
	context: BaseContext,
	input: unknown,
) {
	const parsed = AppRuntimeGoalReadSchema.safeParse(input);
	if (!parsed.success)
		throw createError(ErrorCodes.BAD_REQUEST, "Invalid goal read");
	const args = parsed.data;
	const { tediObjectivesContractRouter: goals } =
		await import("../rpc/routers/tedi-objectives");
	if (args.view === "selected") {
		const selected = await Promise.all(
			args.ids.map((id) => call(goals.getById, { id }, { context })),
		);
		return {
			// A goal deleted since the draft opened stays out of the scorecard.
			goals: selected
				.filter((goal) => goal.status !== "failed")
				.map((goal) => projectQuarterGoal(goal, args.quarter)),
		};
	}
	if (args.view === "access") {
		// Stored snapshots outlive the source goals. Check today's goal-read
		// authority without requiring those individual goals to still exist.
		await call(goals.list, { limit: 1 }, { context });
		return { allowed: true };
	}
	const { data, pagination } = await call(
		goals.list,
		{ offset: args.offset, limit: 24 },
		{ context },
	);
	return {
		goals: data.map((goal) => projectQuarterGoal(goal, args.quarter)),
		nextOffset: pagination.hasMore ? args.offset + pagination.limit : null,
	};
}
