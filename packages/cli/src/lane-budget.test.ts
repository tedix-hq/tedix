import { expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readExecutorBudgets, recordExecutorUsageSignal } from "./lane-budget";
import { testRoutingPolicy } from "./lane-routing.fixture";

it("uses the latest file or run reading while keeping older transcript credits", async () => {
	const directory = mkdtempSync(join(tmpdir(), "tedix-lane-budget-"));
	try {
		const env = { TEDIX_CONFIG_DIR: directory, CLAUDE_CONFIG_DIR: directory };
		const project = join(directory, "projects", "example");
		mkdirSync(project, { recursive: true });
		const configuredFile = join(directory, "usage.json");
		const policy = {
			...testRoutingPolicy,
			budgetFiles: { "claude-code": [configuredFile] },
		};
		const now = Date.now();
		writeFileSync(
			join(project, "session.jsonl"),
			`${JSON.stringify({
				timestamp: new Date(now - 120_000).toISOString(),
				rate_limit_info: {
					five_hour: { utilization: 20 },
					credits: { balance: 7 },
				},
			})}\n{"partial":`,
		);
		writeFileSync(
			configuredFile,
			JSON.stringify({
				timestamp: new Date(now - 60_000).toISOString(),
				rate_limit_info: { five_hour: { utilization: 30 } },
			}),
		);

		const before = await readExecutorBudgets(policy, env, ["claude-code"]);
		expect(before["claude-code"]).toMatchObject({
			readingSource: "transcript",
			remainingPercent: 70,
			credits: { balance: 7 },
		});

		recordExecutorUsageSignal(
			"claude-code",
			{ five_hour: { utilization: 40 } },
			env,
		);

		const after = await readExecutorBudgets(policy, env, ["claude-code"]);
		expect(after["claude-code"]).toMatchObject({
			readingSource: "run-event",
			remainingPercent: 60,
			credits: { balance: 7 },
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
