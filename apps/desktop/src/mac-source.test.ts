import { expect, test } from "bun:test";
import { delivers, sourceVerdict } from "./mac-source";

test("a source-checked identifier delivers only its whole components", () => {
	const identifier = "X-AB-123-456";
	const delivered = (held: string, sent: string, checked = true) =>
		delivers(held, sent, [identifier], checked);
	expect(delivered("AB-123", identifier)).toBe(true);
	expect(delivered("123-456", identifier)).toBe(true);
	expect(delivered("B-123", identifier)).toBe(false);
	expect(delivered("AB-12", identifier)).toBe(false);
	expect(delivered("AB-123", "AB-124")).toBe(false);
	expect(delivered("AB-123", "Reference AB-123", false)).toBe(false);
	expect(delivered("AB-123", identifier, false)).toBe(false);
	expect(
		delivers("AB-123", identifier, [identifier, `(${identifier})`], true),
	).toBe(true);
	expect(
		delivers("AB-123", identifier, [identifier, "(AB-123/457)"], true),
	).toBe(false);
});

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

test("copied text is a whole value from a source, not a piece of one", () => {
	const copied = (
		text: string,
		source: string,
		task = "Copy the reference exactly",
	) => sourceVerdict(task, text, [source], true);
	for (const [text, source] of [
		["AB-12", "AB-12-9"],
		["AB-12", "Ref X-AB-12"],
		["AB_12", "AB_12_9"],
		["report", "report.pdf"],
		["example.com", "ada@example.com"],
		["2026/01", "2026/01/15"],
		["12", "Opens 12:30"],
		["AB-", "AB-12"],
		["AB-12", "AB-12\u20119"],
		["ключ-1", "ключ-1-2"],
		["481", "Balance - 481"],
		["481", "Balance \u2212 481"],
		["$481", "Balance - $481"],
	] as const)
		expect([text, source, copied(text, source)]).not.toEqual([
			text,
			source,
			"shown",
		]);
	// The request's own words are no source for copied text.
	expect(copied("copy", "unrelated", "Copy the label exactly")).toBe("unknown");
	expect(copied("AB-12", "AB-12-9", "Copy AB-12 from Safari")).toBe("differs");
	for (const [text, source] of [
		["AB-12", "Reference: AB-12."],
		["AB-12", "Reference:AB-12, then more"],
		["AB-12", "(AB-12) ref=AB-12"],
		["AB-12-9", "AB-12-9"],
		["AB-12", "AB-12-9 and AB-12"],
		["Cobalt Meadow", "Cobalt Meadow - 481"],
		["481", "- 480\n- 481"],
		["481", "Total:\n- 481"],
		["-481", "Change -481"],
		["Paris", "Paris\u2014the city"],
		["東京", "住所 東京。"],
		["Café 12", "Cafe\u0301\n12."],
	] as const)
		expect([text, source, copied(text, source)]).toEqual([
			text,
			source,
			"shown",
		]);
	// A part the planner worked out, and composed words, are not held to this.
	const task = "Put the first part of the reference in the field.";
	expect(sourceVerdict(task, "AB-12", ["AB-12-9"], false)).toBe("shown");
	expect(sourceVerdict("Copy the label", "copy", ["unrelated"], false)).toBe(
		"given",
	);
});
