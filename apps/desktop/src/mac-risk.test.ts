import { expect, test } from "bun:test";
import { repeatNeedsLook, stepRisk, type StepTarget } from "./mac-risk";

const target = (over: Partial<StepTarget> = {}): StepTarget => ({
	fingerprint: "hash",
	routine: true,
	bundle: "com.apple.TextEdit",
	...over,
});
const step = (action: string, text = "") =>
	({ action, text }) as Parameters<typeof stepRisk>[0];

test("inside an approved task only steps that cannot send, remove, replace or leave the window run without a question", () => {
	const note = target({ role: "AXTextArea", document: true });
	expect(stepRisk(step("type", "done"), note)).toBeUndefined();
	expect(stepRisk(step("press", "cmd+s"), note)).toBeUndefined();
	expect(stepRisk(step("press", "Shift+Command+Left"), note)).toBeUndefined();
	expect(stepRisk(step("press", "return"), note)).toBeUndefined();
	expect(stepRisk(step("press", "backspace"), note)).toBeUndefined();
	expect(stepRisk(step("click"), note)).toBeUndefined();
	expect(stepRisk(step("click"), target({ label: "Bold" }))).toBeUndefined();
	// The app's own save panel belongs to the task, down to Return.
	const panel = target({
		fingerprint: "dialog:hash",
		savePanel: true,
		role: "AXTextField",
	});
	expect(stepRisk(step("type", "notes.txt"), panel)).toBeUndefined();
	expect(stepRisk(step("press", "return"), panel)).toBeUndefined();
	expect(
		stepRisk(step("click"), { ...panel, role: "AXButton", label: "Save" }),
	).toBeUndefined();

	// A message field is a text area too: Return there sends.
	expect(
		stepRisk(step("press", "return"), target({ role: "AXTextArea" })),
	).toBeDefined();
	expect(
		stepRisk(step("type", "hello\n"), target({ role: "AXTextField" })),
	).toBeDefined();
	// Delete on a selected message or file is not an edit.
	expect(
		stepRisk(step("press", "delete"), target({ role: "AXRow" })),
	).toBeDefined();
	expect(stepRisk(step("press", "cmd+delete"), note)).toBeDefined();
	expect(stepRisk(step("press", "cmd+w"), note)).toBeDefined();
	expect(stepRisk(step("press", "cmd+shift+d"), note)).toBeDefined();
	// The name on the control decides, whatever the model called the step.
	for (const label of [
		"Send",
		"Move to Trash",
		"Delete Note…",
		"Don’t Save",
		"Replace",
		"Buy Now",
		"Install",
		"Share…",
		"Sign In",
		"Löschen",
		"Überschreiben",
		"Nicht sichern",
	])
		expect(stepRisk(step("click"), target({ label }))).toBeDefined();
	expect(stepRisk(step("click"), target({ label: "Border" }))).toBeUndefined();
	// What goes to the log names the kind of risk, never the control.
	expect(stepRisk(step("click"), target({ label: "Send" }))?.kind).toBe(
		"risky-name",
	);
	// The replace question after Save is an ordinary dialog.
	expect(
		stepRisk(
			step("click"),
			target({ fingerprint: "dialog:hash", label: "OK" }),
		),
	).toBeDefined();
	// What the Mac cannot name or identify, asks.
	expect(stepRisk(step("click"), target({ role: "AXGroup" }))).toBeDefined();
	expect(
		stepRisk(step("click"), target({ fingerprint: "unknown" })),
	).toBeDefined();
	expect(
		stepRisk(step("click"), target({ label: "Next", routine: false })),
	).toBeDefined();
	expect(stepRisk(step("open_app", "Mail"), note)).toBeDefined();
	expect(
		stepRisk(
			step("drag"),
			target({ role: "AXRow", bundle: "com.apple.finder" }),
		),
	).toBeDefined();
});

test("Space on a focused control asks what a click on it asks", () => {
	const button = (label?: string) => target({ role: "AXButton", label });
	for (const label of ["Send", "Senden", "Delete", "Allow", undefined])
		for (const press of [step("press", "Space"), step("type", " ")])
			expect(stepRisk(press, button(label))).toEqual(
				stepRisk(step("click"), button(label))!,
			);
	expect(stepRisk(step("press", "space"), button("Bold"))).toBeUndefined();
	// A box the Mac cannot name, and a control it gives no kind for.
	for (const role of ["AXCheckBox", "AXUnknown", undefined])
		expect(stepRisk(step("press", "space"), target({ role }))?.kind).toBe(
			"unnamed-control",
		);
	// Ordinary spaces: in a field, on a page, and in a sentence.
	for (const role of ["AXTextField", "AXTextArea", "AXWebArea", "AXGroup"]) {
		expect(stepRisk(step("press", "space"), target({ role }))).toBeUndefined();
		expect(
			stepRisk(step("type", "two words"), target({ role })),
		).toBeUndefined();
	}
});

test("without cards a second save, send or click is held back for a new look, moving and typing are not", () => {
	const press = (text: string) => ({ action: "press", text });
	expect(repeatNeedsLook(press("cmd+s"), press("Command+S"), true)).toBe(true);
	// On a saved document this makes a copy.
	expect(repeatNeedsLook(press("cmd+s"), press("shift+cmd+s"), false)).toBe(
		true,
	);
	expect(repeatNeedsLook(press("cmd+return"), press("cmd+return"), true)).toBe(
		true,
	);
	expect(repeatNeedsLook({ action: "click" }, { action: "click" }, true)).toBe(
		true,
	);
	expect(repeatNeedsLook({ action: "click" }, { action: "click" }, false)).toBe(
		false,
	);
	expect(repeatNeedsLook(press("down"), press("down"), true)).toBe(false);
	expect(repeatNeedsLook(press("tab"), press("tab"), true)).toBe(false);
	expect(
		repeatNeedsLook(
			{ action: "type", text: "a" },
			{ action: "type", text: "a" },
			true,
		),
	).toBe(false);
	expect(
		repeatNeedsLook({ action: "scroll" }, { action: "scroll" }, true),
	).toBe(false);
});
