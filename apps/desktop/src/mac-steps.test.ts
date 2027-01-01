import { expect, it } from "bun:test";
import { sessionEndReason } from "./mac-assist-result";
import { macReport, noVisibleChange, reportText } from "./mac-steps";

const english = (en: string) => en;
const german = (_: string, de: string) => de;

it("does not report a step without a visible change as one that worked", () => {
	const steps = ["Opened Notes", "Clicked in Notes"];
	noVisibleChange(steps);
	noVisibleChange(steps);
	const report = macReport({
		asked: "Add a note",
		steps,
		secrets: [],
		startedAt: 0,
		endedAt: 0,
		outcome: "blocked: Nothing happened.",
	});
	expect(reportText(report, english)).toContain(
		"2. Clicked in Notes (no visible change)\n",
	);
	expect(reportText(report, english)).toEndWith(
		"Last step that worked: Opened Notes",
	);
	expect(reportText(report, german, true)).toContain(
		"(keine sichtbare Änderung)",
	);
	const none = { ...report, steps: ["Clicked in Notes (no visible change)"] };
	expect(reportText(none, english)).toEndWith("No step had worked yet.");
});

it("tells a wrong target, where nothing was sent, from an unconfirmed action", () => {
	expect(
		sessionEndReason("Target changed. Check the window and ask again."),
	).toBe("target changed");
	for (const result of [
		"The window changed. Check whether the action went through before trying again.",
		"Could not verify the edit. Check the field before trying again.",
		"Could not confirm the action. Check what happened before trying again.",
	])
		expect(sessionEndReason(result)).toBe("action unconfirmed");
});
