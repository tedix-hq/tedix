import { expect, mock, test } from "bun:test";
import { parseOptions } from "./options";
import { runOrgUsageCommand } from "./org-usage";

test.each([
	["cost", "--model example-model"],
	["cost", "--model=example-model"],
	["ledger", "--model example-model"],
	["ledger", "--model=example-model"],
])("usage %s forwards %s to the gateway", async (verb, flag) => {
	const getCost = mock((_input: unknown) => ({ totals: {}, byTedi: [] }));
	const getLedger = mock((_input: unknown) => ({ totals: {}, rows: [] }));
	const client = {
		runCode: async (source: string) => ({
			result: await new Function(
				"codemode",
				"organizations",
				`return (${source})()`,
			)(
				{ __runtime: async () => ({ organizationId: "test-org" }) },
				{ get_cost_drilldown: getCost, get_billing_ledger: getLedger },
			),
		}),
	};
	const { options } = parseOptions([
		"usage",
		verb,
		...flag.split(" "),
		"--json",
	]);

	await runOrgUsageCommand(client, options.positionals ?? [], {
		json: options.json,
		model: options.usageModel,
	});

	const request = verb === "cost" ? getCost : getLedger;
	expect(request.mock.calls).toEqual([
		[{ organizationId: "test-org", model: "example-model" }],
	]);
});

test("usage daily renders the gateway's data rows as JSON and as a table", async () => {
	const days = [
		{ day: "2026-12-09", aiPercent: 1.5, toolRunPercent: 0.5, toolPercent: 0 },
	];
	const getDailyUsage = mock((_input: { window: string }) => ({ data: days }));
	const client = {
		runCode: async (source: string) => ({
			result: await new Function("billing", `return (${source})()`)({
				get_daily_usage: getDailyUsage,
			}),
		}),
	};
	const run = (args: string[]) => {
		const { options } = parseOptions(["usage", "daily", ...args]);
		return runOrgUsageCommand(client, options.positionals ?? [], {
			json: options.json,
			period: options.usagePeriod,
		});
	};

	expect(JSON.parse(await run(["--period", "7d", "--json"]))).toEqual(days);
	expect(await run([])).toMatch(
		/^Day\s+AI %\s+Tool runs %\s+Tools %\n2026-12-09\s+1.5\s+0.5\s+0$/,
	);
	expect(getDailyUsage.mock.calls).toEqual([
		[{ window: "7d" }],
		[{ window: "month" }],
	]);
});

test("usage codemode queries the selected window and prints the gateway's counts", async () => {
	const counts = {
		totalCalls: 9,
		successCalls: 8,
		failedCalls: 1,
		successRate: 88.9,
		avgDurationMs: 21,
	};
	const summary = {
		byNamespace: [{ namespace: "work", ...counts }],
		topTools: [
			{
				namespace: "work",
				toolName: "work.get_item",
				...counts,
				p50DurationMs: 20,
			},
		],
		execSummary: {
			totalExecs: 3,
			successExecs: 2,
			failedExecs: 1,
			successRate: 66.7,
			avgDurationMs: 31,
			avgToolCount: 3,
			avgNamespaceCount: 1,
		},
	};
	const getSummary = mock((_input: { from: string; to: string }) => summary);
	const client = {
		runCode: async (source: string) => ({
			result: await new Function("analytics", `return (${source})()`)({
				get_codemode_analytics_summary: getSummary,
			}),
		}),
	};
	const run = (args: string[]) => {
		const { options } = parseOptions([
			"usage",
			"codemode",
			"--period",
			"7d",
			...args,
		]);
		return runOrgUsageCommand(client, options.positionals ?? [], {
			json: options.json,
			period: options.usagePeriod,
		});
	};

	const output = await run([]);
	expect(output).toMatch(/Namespace\s+Calls\nwork\s+9/);
	expect(output).toMatch(/Top tool\s+Calls\nwork\.get_item\s+9/);
	expect(output).toContain("Executions 3  Succeeded 2  Failed 1");
	const json = JSON.parse(await run(["--json"]));
	expect(json).toMatchObject({ period: "7d", ...summary });
	expect(getSummary.mock.calls[1]).toEqual([{ from: json.from, to: json.to }]);
	expect(Date.parse(json.to) - Date.parse(json.from)).toBe(7 * 86_400_000);
});
