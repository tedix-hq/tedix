import { expect, test } from "bun:test";
import { noteRequest, screenQuestion, suggestQuestion } from "./mac-suggest";

test("only explicit new-note requests can write a summary", () => {
	expect(noteRequest("Put that summary in a new note in Apple Notes.")).toBe(
		"previous",
	);
	expect(noteRequest("Summarize this and save it in a new note in Notes")).toBe(
		"visible",
	);
	expect(
		noteRequest("Don't put that summary in a new note in Notes"),
	).toBeUndefined();
	expect(
		noteRequest("Save that summary in a new note in Notes and email it"),
	).toBeUndefined();
});

test("a summary stays read-only without swallowing follow-up actions", () => {
	expect(
		suggestQuestion(
			"Read this project brief and summarize it in one sentence.",
		),
	).toContain("Do not act");
	expect(suggestQuestion("Summarize this and put it in Notes")).toBeUndefined();
});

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
