import { expect, test } from "bun:test";
import { screenQuestion, suggestQuestion } from "./mac-suggest";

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

test("a question is read off the picture, a request is not", () => {
	for (const text of [
		"Is Show details visible?",
		"What is visible?",
		"How many files are selected",
		"Wo ist der Knopf zum Speichern?",
	])
		expect(screenQuestion(text)).toContain("Do not act");
	for (const text of [
		"Click Show details",
		"Can you open Mail?",
		"How about opening Mail?",
		"Island",
		"Zeig mir die Rechnungen",
	])
		expect(screenQuestion(text)).toBeUndefined();
});
