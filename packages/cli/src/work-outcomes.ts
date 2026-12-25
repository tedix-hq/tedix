import { GetAttemptOutcomeSummaryResultSchema } from "@tedix/api-contract/schemas/work-agent-metrics";
import { WorkItemKindSchema } from "@tedix/api-contract/schemas/work-item-fields";
import { stripControlChars } from "./terminal";
import type { WorkContext } from "./work";
import { projectArg } from "./work-list-filters";
import { boardCall } from "./work-native";
import { relativeTimeToIso } from "./work-date";
import { fail, ok } from "./work-output";

const OUTCOMES_MAX_LIMIT = 1000;

const percent = (rate: number) => `${Math.round(rate * 100)}%`;

const dollars = (usd: number | null) =>
	usd === null ? "—" : `$${usd.toFixed(2)}`;

function minutesAndSeconds(ms: number | null): string {
	if (ms === null) return "—";
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** `outcomes` — finished Attempts per task kind, tool and model. */
export async function workOutcomes(
	ctx: WorkContext,
	positional: string,
): Promise<number> {
	if (positional || ctx.work.input !== undefined)
		throw new Error(
			"Usage: tedix work outcomes [--project <id>] [--kind <kind>] [--since <duration|iso>] [--until <duration|iso>] [--limit <n>] [--json]",
		);
	const kind = ctx.work.kind?.trim();
	if (kind !== undefined && !WorkItemKindSchema.safeParse(kind).success)
		throw new Error(
			`work outcomes --kind must be one of ${WorkItemKindSchema.options.join("|")}, got "${ctx.work.kind}"`,
		);
	const now = Date.now();
	const since =
		ctx.work.since === undefined
			? undefined
			: relativeTimeToIso(ctx.work.since, now, "--since", -1);
	const until =
		ctx.work.until === undefined
			? undefined
			: relativeTimeToIso(ctx.work.until, now, "--until", -1);
	if (since && until && Date.parse(since) >= Date.parse(until))
		throw new Error("work outcomes --since must be earlier than --until");
	const limit = ctx.work.limit;
	if (
		limit !== undefined &&
		(!Number.isInteger(limit) || limit < 1 || limit > OUTCOMES_MAX_LIMIT)
	)
		throw new Error(
			`work outcomes --limit requires an integer from 1 to ${OUTCOMES_MAX_LIMIT}`,
		);

	const call = await boardCall(ctx, "work.get_attempt_outcome_summary", {
		...projectArg(ctx.work.project),
		...(kind ? { workKind: kind } : {}),
		...(since ? { since } : {}),
		...(until ? { until } : {}),
		...(limit !== undefined ? { limit } : {}),
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not read Attempt outcomes: ${call.error.message}`,
		);
	const parsed = GetAttemptOutcomeSummaryResultSchema.safeParse(call.value);
	if (!parsed.success) {
		const message = "The server did not return an Attempt outcome summary.";
		return fail(ctx, { message }, message);
	}
	const { rows } = parsed.data;
	return ok(ctx, { observedAt: parsed.data.observedAt, rows }, () => {
		if (rows.length === 0) {
			console.log("No finished Attempts in this window.");
			return;
		}
		const table = rows.map((row) => [
			row.workKind,
			stripControlChars(row.tool ?? "—"),
			stripControlChars(row.model ?? "—"),
			stripControlChars(row.effort ?? "—"),
			String(row.attempts),
			percent(row.successRate),
			percent(row.landedRate),
			percent(row.expired / row.attempts),
			percent(row.reworkRate),
			dollars(row.costUsd),
			dollars(row.costPerSuccessUsd),
			minutesAndSeconds(row.timePerSuccessMs),
		]);
		const header = [
			"KIND",
			"TOOL",
			"MODEL",
			"EFFORT",
			"ATTEMPTS",
			"SUCCESS",
			"LANDED",
			"EXPIRED",
			"REWORK",
			"COST",
			"COST/SUCCESS",
			"TIME/SUCCESS",
		];
		const widths = header.map((title, column) =>
			Math.max(title.length, ...table.map((row) => row[column]!.length)),
		);
		const line = (cells: string[]) =>
			cells
				.map((cell, column) =>
					column >= 4
						? cell.padStart(widths[column]!)
						: cell.padEnd(widths[column]!),
				)
				.join("  ")
				.trimEnd();
		console.log(line(header));
		for (const row of table) console.log(line(row));
	});
}
