import { expect, test } from "bun:test";
import {
	displayWidth,
	fitTableWidths,
	renderInline,
	renderMarkdown,
	truncateToWidth,
} from "./markdown";
import { stripControlChars } from "./terminal";

const color = { enabled: true };

test("keeps the ANSI and width helpers available through markdown", () => {
	expect(renderInline("**bold** and `code`", color)).toBe(
		"\x1b[1mbold\x1b[0m and \x1b[36mcode\x1b[0m",
	);
	expect(displayWidth("界e\u0301")).toBe(3);
	expect(truncateToWidth("界abc", 3)).toBe("界…");
	expect(fitTableWidths([5, 1], 7)).toEqual([3, 1]);
});

test("renders a fitted table and resumes block rendering at the next fence", () => {
	const markdown = [
		"| Name | N |",
		"| --- | --- |",
		"| 界abc | 1 |",
		"```text",
		"| raw | code |",
		"```",
		"# After",
	].join("\n");

	expect(stripControlChars(renderMarkdown(markdown, color, 7))).toBe(
		"Na… │ N\n────┼──\n界… │ 1\n┌─ text\n│ | raw | code |\n└─\nAfter",
	);
});

test("uses the table list fallback for narrow terminals and keeps plain output verbatim", () => {
	const markdown = "| A | B |\n| - | - |\n| one | two |";

	expect(stripControlChars(renderMarkdown(markdown, color, 4))).toBe(
		"A: one\nB: two",
	);
	expect(renderMarkdown(markdown, { enabled: false }, 4)).toBe(markdown);
});
