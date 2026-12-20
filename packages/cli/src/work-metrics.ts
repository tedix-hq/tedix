import {
	WorkLeadTimeSchema,
	type WorkDashboardScope,
} from "@tedix/api-contract/schemas/os-work-dashboard";
import { GetAgentScorecardResultSchema } from "@tedix/api-contract/schemas/work-agent-metrics";
import { stripControlChars } from "./terminal";
import type { WorkContext } from "./work";
import { isUuid } from "./work-identity";
import { boardCall } from "./work-native";
import { fail, ok } from "./work-output";

const workScorecardSchema = GetAgentScorecardResultSchema.pick({ daily: true });

export async function workScorecard(ctx: WorkContext): Promise<number> {
	const call = await boardCall(ctx, "work.get_agent_scorecard", {});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not read agent scorecard: ${call.error.message}`,
		);

	const result = workScorecardSchema.safeParse(call.value);
	if (!result.success || !result.data.daily) {
		const message = "The server did not return a 24-hour agent scorecard.";
		return fail(ctx, { message }, message);
	}
	const rows = result.data.daily;
	return ok(ctx, rows, () => {
		if (rows.length === 0) {
			console.log("No agent activity in the last 24 hours.");
			return;
		}
		const printable = rows.map((row) => ({
			...row,
			agent: stripControlChars(row.agent),
			model: row.model === null ? "—" : stripControlChars(row.model),
		}));
		const width = printable.reduce(
			(max, row) => Math.max(max, row.agent.length),
			5,
		);
		console.log(
			`${"AGENT".padEnd(width)}  ${"RUNS".padStart(6)}  FINISHED  FAILED  MODEL`,
		);
		for (const row of printable) {
			console.log(
				`${row.agent.padEnd(width)}  ${String(row.runs).padStart(6)}  ${String(row.finished).padStart(8)}  ${String(row.failed).padStart(6)}  ${row.model}`,
			);
		}
	});
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function formatLeadTime(ms: number | null): string {
	if (ms === null) return "no data";
	if (ms >= DAY_MS) {
		const days = Math.floor(ms / DAY_MS);
		const hours = Math.floor((ms % DAY_MS) / HOUR_MS);
		return hours ? `${days}d ${hours}h` : `${days}d`;
	}
	if (ms >= HOUR_MS) {
		const hours = Math.floor(ms / HOUR_MS);
		const minutes = Math.floor((ms % HOUR_MS) / MINUTE_MS);
		return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
	}
	if (ms >= MINUTE_MS) return `${Math.floor(ms / MINUTE_MS)}m`;
	return `${Math.round(ms / 1000)}s`;
}

function leadTimeScope(ctx: WorkContext): WorkDashboardScope {
	const uuid = (flag: string, value: string | undefined) => {
		const text = value?.trim();
		if (text === undefined) return undefined;
		if (!isUuid(text))
			throw new Error(`work lead-time ${flag} requires a canonical UUID`);
		return text;
	};
	const projectId = uuid("--project", ctx.work.project);
	const epicId = uuid("--epic", ctx.work.epic);
	const objectiveId = uuid("--objective", ctx.work.objective);
	if (objectiveId) {
		if (projectId || epicId)
			throw new Error(
				"work lead-time takes --objective alone, or --project with optional --epic",
			);
		return { kind: "goal", objectiveId };
	}
	if (epicId) {
		if (!projectId) throw new Error("work lead-time --epic requires --project");
		return { kind: "epic", projectId, epicId };
	}
	if (projectId) return { kind: "project", projectId };
	return { kind: "organization" };
}

/** `lead-time` — median Work lead time this week against last week. */
export async function workLeadTime(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (id)
		throw new Error(
			"Usage: tedix work lead-time [--project <id> [--epic <id>] | --objective <id>] [--json]",
		);
	const scope = leadTimeScope(ctx);
	const call = await boardCall(ctx, "work.get_lead_time", scope);
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not read Work lead time: ${call.error.message}`,
		);
	const result = WorkLeadTimeSchema.safeParse(call.value);
	if (!result.success) {
		const message = "The server did not return a Work lead time.";
		return fail(ctx, { message }, message);
	}
	const { thisWeekMs, lastWeekMs } = result.data;
	return ok(ctx, result.data, () => {
		console.log(`This week (last 7 days): ${formatLeadTime(thisWeekMs)}`);
		console.log(`Last week (previous 7 days): ${formatLeadTime(lastWeekMs)}`);
	});
}
