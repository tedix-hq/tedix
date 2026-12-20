import { expect, spyOn, test } from "bun:test";
import {
	createFactoryInput,
	runFactoryCommand,
	setScheduleEnabled,
} from "./factory";

test("factory create builds the gateway input from CLI options", () => {
	expect(
		createFactoryInput({
			goal: "  Send a report  ",
			cadence: "hourly",
			everyHours: "6",
			output: "  Reports  ",
			outputKind: "sheet",
			maxProposals: "0",
		}),
	).toEqual({
		goal: "Send a report",
		cadence: "hourly",
		everyHours: 6,
		output: "Reports",
		outputKind: "sheet",
		maxProposals: 0,
	});
	expect(() =>
		createFactoryInput({ goal: "Send a report", everyHours: "6" }),
	).toThrow("--every-hours needs --cadence hourly");
});

test("factory pause and resume preserve other frontmatter and the body", () => {
	const skill = [
		"---",
		"capabilities:",
		"  schedule:",
		'    cron: "15 * * * *"',
		"  other:",
		"    enabled: true",
		"---",
		"Body",
	].join("\r\n");
	const paused = setScheduleEnabled(skill, false);
	expect(paused).toBe(
		skill.replace("  schedule:\r\n", "  schedule:\r\n    enabled: false\r\n"),
	);
	expect(setScheduleEnabled(paused, true)).toBe(skill);
});

test("factory status formats the gateway verdict", async () => {
	const stdout = spyOn(console, "log").mockImplementation(() => {});
	try {
		const exitCode = await runFactoryCommand("status reports", {
			client: {
				runCode: async () => ({
					data: [{ slug: "reports", verdict: "paused", ranToday: true }],
				}),
			},
			color: { enabled: false },
			json: false,
			factory: {},
		});
		expect(exitCode).toBe(0);
		expect(stdout).toHaveBeenCalledWith(
			"paused      reports    ran today: yes  next: - (paused)",
		);
	} finally {
		stdout.mockRestore();
	}
});
