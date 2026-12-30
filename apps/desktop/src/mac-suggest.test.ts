import {
	sourceQuestion,
	transferRequest,
	transferTarget,
	verifiedLine,
} from "./mac-transfer";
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

test("a transfer requires a unique source and an exact independent reading", () => {
	const task =
		"Read the sentence about Lea on this page. Open TextEdit, then type that sentence once into the empty River.txt document.";
	const line = "Lea will bring eight chairs on Thursday.";
	const evidence: [string, number][] = [
		["River project", 1],
		[line, 1],
	];
	expect(transferRequest(task)).toBe(true);
	const question = sourceQuestion(task, "TextEdit");
	expect(question).toContain("sentence about Lea");
	expect(question).not.toMatch(/TextEdit|River|type that/i);
	expect(verifiedLine(task, "done: " + task, evidence)).toBeUndefined();
	expect(transferTarget(task, ["TextEdit", "Mail"])).toEqual({
		app: "TextEdit",
		file: "River.txt",
	});
	expect(verifiedLine(task, "done: " + line, evidence)).toBe(line);
	expect(
		verifiedLine(
			task,
			"done: Lea will bring nine chairs on Thursday.",
			evidence,
		),
	).toBeUndefined();
	expect(verifiedLine(task, "done: " + line, [])).toBeUndefined();
	expect(
		verifiedLine(task, "done: " + line, [
			...evidence,
			["Lea will bring ten chairs.", 1],
		]),
	).toBeUndefined();
	expect(transferRequest("Write a sentence in Pages")).toBe(false);
	expect(transferRequest("Copy this text into Pages")).toBe(true);
	expect(
		transferTarget("Copy this line into Pages or into Mail", ["Pages", "Mail"]),
	).toBeUndefined();
	expect(transferRequest("Copy the visible sentence into Pages")).toBe(true);
	expect(transferRequest('Type "a sentence in a document"')).toBe(false);
});
