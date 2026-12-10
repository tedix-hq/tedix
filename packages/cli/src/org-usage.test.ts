import { expect, test } from "bun:test";
import { rootHelp, topLevelHelp } from "./command-registry";
import { completionCommands } from "./completion";
import { parseOptions } from "./options";
import { runOrgUsageCommand } from "./org-usage";

const organizationId = "11111111-1111-4111-8111-111111111111";

async function usage(
	args: string[],
	tool: string,
	input: Record<string, unknown>,
	result: unknown,
) {
	const { command, options } = parseOptions(["usage", ...args]);
	expect(command).toBe("usage");
	const calls: unknown[] = [];
	const output = await runOrgUsageCommand(
		{
			runCode: async (program) => ({
				result: await new Function("codemode", "org", `return (${program})()`)(
					{ __runtime: async () => ({ organizationId }) },
					{
						[tool]: (args: unknown) => {
							calls.push(args);
							return result;
						},
					},
				),
			}),
		},
		options.positionals ?? [],
		{
			json: options.json,
			period: options.usagePeriod,
			tediId: options.usageTedi,
			source: options.usageSource,
			model: options.usageModel,
			limit: options.limit,
		},
	);
	expect(calls).toEqual([{ organizationId, ...input }]);
	return output;
}

test("usage defaults to summary and keeps totals and tedi breakdown in JSON", async () => {
	const summary = {
		totals: { totalTokens: 42, estimatedCostUsd: 0 },
		tediBreakdown: [
			{ tediName: "Example", totalTokens: 42, estimatedCostUsd: 0 },
		],
	};
	const output = await usage(["--json"], "get_org_usage", {}, summary);
	expect(JSON.parse(output)).toEqual(summary);
});

test("usage cost forwards filters and renders a table with totals", async () => {
	const output = await usage(
		[
			"cost",
			"--period",
			"7d",
			"--tedi",
			"tedi-id",
			"--source",
			"api",
			"--model=example/model",
			"--limit",
			"3",
		],
		"get_cost_drilldown",
		{
			period: "7d",
			tediId: "tedi-id",
			source: "api",
			model: "example/model",
			sessionLimit: 3,
		},
		{
			totals: { totalTokens: 42, estimatedCostUsd: null, billableCostUsd: 0 },
			byTedi: [
				{
					label: "Example",
					totalTokens: 42,
					totalCostUsd: null,
					billableCostUsd: 0,
				},
			],
		},
	);
	expect(output).toMatch(/^Tedi\s+Tokens\s+Estimated USD\s+Billable USD/);
	expect(output).toMatch(
		/\nExample\s+42\s+unknown\s+0\nTotal\s+42\s+unknown\s+0/,
	);
});

test("usage ledger forwards the row limit and reports how many rows are shown", async () => {
	const output = await usage(
		["ledger", "--limit", "1"],
		"get_billing_ledger",
		{ limit: 1 },
		{
			totals: { totalTokens: 42 },
			rows: [
				{
					snapshotAt: "2026-12-10T00:00:00Z",
					tediName: "Example",
					source: "api",
					model: "example/model",
					totalTokens: 42,
					estimatedCostUsd: 0,
				},
			],
			pagination: { returnedRows: 1, totalRows: 2 },
		},
	);
	expect(output).toContain("example/model");
	expect(output).toContain("Showing 1 of 2 billing rows.");
});

test("usage daily prints each day's shares and keeps them in JSON", async () => {
	const days = [
		{ day: "2026-12-09", aiPercent: 1.5, toolRunPercent: 0.5, toolPercent: 0 },
	];
	const run = (args: string[]) => {
		const { options } = parseOptions(["usage", ...args]);
		const programs: string[] = [];
		return runOrgUsageCommand(
			{
				runCode: async (program) => {
					programs.push(program);
					return {
						result: await new Function("billing", `return (${program})()`)({
							get_daily_usage: () => days,
						}),
					};
				},
			},
			options.positionals ?? [],
			{ json: options.json, period: options.usagePeriod },
		).then((output) => ({ output, programs }));
	};
	const json = await run(["daily", "--period", "7d", "--json"]);
	expect(JSON.parse(json.output)).toEqual(days);
	expect(json.programs[0]).toContain('window: "7d"');
	expect((await run(["daily"])).output).toMatch(
		/Day\s+AI %\s+Tool runs %\s+Tools %\n2026-12-09\s+1.5\s+0.5\s+0/,
	);
});

test("usage is discoverable in help and shell completion", () => {
	expect(rootHelp()).toContain("tedix usage");
	expect(topLevelHelp("usage")).toContain("tedix usage ledger");
	expect(
		completionCommands().find((command) => command.names.includes("usage")),
	).toMatchObject({
		verbs: ["summary", "cost", "ledger", "daily"],
		flags: ["--period", "--tedi", "--source", "--model"],
	});
});
