import { expect, test } from "bun:test";
import { createFactoryInput, setScheduleEnabled } from "./factory";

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
	).toThrow();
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
