import { expect, test } from "bun:test";
import { sourceVerdict } from "./mac-source";

test("typed text is compared with its source exactly, punctuation included", () => {
	const verdict = (text: string, source: string, task = "Copy it over.") =>
		sourceVerdict(task, text, [source]);
	// Held: a number or a word that is nearly the source's.
	for (const [text, source] of [
		["Cobalt Meadow 4810", "Reference: Cobalt Meadow 481."],
		["Cobalt Meadow 481", "Cobalt Meadow 4810"],
		["4.81", "Total 481"],
		["481", "Change -481"],
		["AB12", "Code AB 12"],
		["Amber Shora", "Amber Shore"],
	] as const)
		expect([text, verdict(text, source)]).toEqual([text, "differs"]);
	expect(verdict("Cobalt Meadow 481", "Cobalt\nMeadow 481.")).toBe("shown");
	expect(verdict("7350", "Lantern 7350")).toBe("shown");
	expect(verdict("-4.81", "Change -4.81 today")).toBe("shown");
	// Composed text and an unread source are never called checked.
	expect(verdict("Thanks, see you Friday", "Can you come Friday?")).toBe(
		"unknown",
	);
	expect(sourceVerdict("Copy it over.", "481", [])).toBe("unknown");
	expect(verdict("481", "4810", "Type 481")).toBe("given");
	// A long document stays quick.
	const long = "word 123 ".repeat(7000);
	const start = performance.now();
	expect(verdict("Cobalt Meadow 481 ".repeat(11).trim(), long)).toBe("unknown");
	expect(performance.now() - start).toBeLessThan(1000);
});
