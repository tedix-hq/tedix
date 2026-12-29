import { expect, test } from "bun:test";
import { suggestQuestion } from "./mac-suggest";

test("only the plain question gets a suggestion", () => {
	for (const text of [
		"What now?",
		"What am I looking at?",
		"Okay Tedix, what should I do next?",
		"Was jetzt?",
		"Was sehe ich hier?",
	])
		expect(suggestQuestion(text)).toContain("Do not act");
	for (const text of [
		"What now runs on this server?",
		"Open the next page",
		"What is this invoice for?",
		"Was ist das für ein Knopf?",
	])
		expect(suggestQuestion(text)).toBeUndefined();
});
