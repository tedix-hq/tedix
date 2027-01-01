import { expect, test } from "bun:test";
import { asksForCopy, sourceVerdict } from "./mac-source";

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

test("only a request to take text over must find it in the source first", () => {
	for (const task of [
		"Read the reference phrase from Safari into the open document without saving.",
		"Copy the code from Mail to TextEdit",
		"Übertrage die Nummer aus Mail in die Notiz",
		"Lies die Referenz aus Safari in das Dokument",
	])
		expect([task, asksForCopy(task)]).toEqual([task, true]);
	for (const task of [
		"Write a reply to the message from Anna in Mail",
		"Read the email from Mail and write a reply into the note",
		"Summarize the page in Safari into my note",
		"Change 481 to 4810 in this document",
		"Lies die Mail und antworte in der Notiz",
	])
		expect([task, asksForCopy(task)]).toEqual([task, false]);
});
