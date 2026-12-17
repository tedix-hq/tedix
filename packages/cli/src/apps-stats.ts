import * as z from "zod";
import {
	AppSummarySchema,
	AppToolBreakdownSchema,
} from "@tedix/api-contract/schemas/app-analytics-schemas";
import {
	innerFailureMessage,
	resolveCodeResult,
	truncationErrorMessage,
} from "./code-result";
import { stripControlChars } from "./terminal";
import type { GatewayProjectionClient } from "./gateway-projection";

export function appsUsage(): string {
	return `tedix apps stats <app> [--period 24h|7d|30d] [--json]

Show how an app's tools are used, from the same analytics as the Tedix OS app analytics page.
<app> is the app's slug or ID. The period defaults to 7d.
Prints the app's total events, tool calls and success rate, then calls and errors per tool.`;
}

const PERIODS: Record<string, number> = { "24h": 1, "7d": 7, "30d": 30 };
const TOOL_LIMIT = 200;

const StatsSchema = z.object({
	app: z.object({ id: z.string(), name: z.string(), slug: z.string() }),
	summary: AppSummarySchema,
	breakdown: AppToolBreakdownSchema,
});

/** Same window shape as the OS page: end snapped to the minute. */
export function appStatsRange(
	days: number,
	now: Date = new Date(),
): { from: string; to: string } {
	const end = new Date(now);
	end.setSeconds(0, 0);
	const start = new Date(end);
	start.setDate(end.getDate() - days);
	return { from: start.toISOString(), to: end.toISOString() };
}

function table(headers: string[], rows: string[][]): string {
	const widths = headers.map((header, i) =>
		Math.max(header.length, ...rows.map((row) => row[i]?.length ?? 0)),
	);
	return [headers, ...rows]
		.map((row) =>
			row
				.map((cell, i) => cell.padEnd(widths[i] ?? 0))
				.join("  ")
				.trimEnd(),
		)
		.join("\n");
}

export async function runAppsCommand(
	client: GatewayProjectionClient,
	positionals: string[],
	options: { json: boolean; period?: string },
): Promise<string> {
	const [verb, app, extra] = positionals;
	if (verb !== "stats" || !app || extra !== undefined)
		throw new Error(appsUsage());
	const period = options.period ?? "7d";
	const days = PERIODS[period];
	if (days === undefined)
		throw new Error("--period must be 24h, 7d or 30d for apps stats");
	const range = appStatsRange(days);
	const program = `async () => {
		const ref = ${JSON.stringify(app)};
		const range = ${JSON.stringify(range)};
		const found = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)
			? await apps.get_app({ appId: ref })
			: await apps.get_app_by_slug({ slug: ref });
		if (!found?.id) throw new Error("No app found for " + ref);
		const [summary, breakdown] = await Promise.all([
			analytics.get_app_summary({ appId: found.id, ...range }),
			analytics.get_app_tool_breakdown({ appId: found.id, ...range, limit: ${TOOL_LIMIT} }),
		]);
		return { app: { id: found.id, name: found.name, slug: found.slug }, summary, breakdown };
	}`;
	const result = await resolveCodeResult(
		(page) => client.runCode(page),
		await client.runCode(program),
	);
	if (result.failures?.length)
		throw new Error(innerFailureMessage(result.failures));
	if (result.truncated) throw new Error(truncationErrorMessage(result));
	const parsed = StatsSchema.safeParse(result.value);
	if (!parsed.success)
		throw new Error("The gateway returned an unexpected apps stats result");
	const { app: info, summary, breakdown } = parsed.data;
	if (options.json)
		return JSON.stringify({ period, ...range, ...parsed.data }, null, 2);
	const tools = breakdown.tools;
	const errors = tools.reduce((sum, tool) => sum + tool.failedCalls, 0);
	const capped = tools.length >= TOOL_LIMIT ? ` (top ${TOOL_LIMIT} tools)` : "";
	const rows = tools.map((tool) => [
		stripControlChars(tool.toolName),
		String(tool.totalCalls),
		String(tool.failedCalls),
		`${Math.round(tool.successRate)}%`,
	]);
	return [
		`${stripControlChars(info.name)} (${stripControlChars(info.slug)}) — last ${period}`,
		`Events ${summary.totalEvents}  Tool calls ${summary.toolCalls}  Success rate ${Math.round(summary.successRate)}%  Tool errors ${errors}${capped}  Unique users ${summary.uniqueUsers}`,
		"",
		rows.length
			? table(["Tool", "Calls", "Errors", "Success"], rows)
			: "No tool calls in this period.",
	].join("\n");
}
