import { expect, mock, test } from "bun:test";
import { parseOptions } from "./options";
import { runOrgUsageCommand } from "./org-usage";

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
