import { describe, expect, test } from "bun:test";
import {
	CODE_RESULT_HANDLE_PAGE_CHARS,
	innerFailureMessage,
	readCodeResultHandle,
} from "./code-result";

describe("innerFailureMessage", () => {
	test("strips terminal escapes from tool names and errors", () => {
		expect(
			innerFailureMessage([
				{ tool: "work.\x1b[2Jread", error: "\x1b[2JCould not read" },
			]),
		).toEndWith("\n  work.read: Could not read");
	});
});

describe("readCodeResultHandle", () => {
	test("stops an endless stream at the accumulated size limit", async () => {
		const text = "x".repeat(CODE_RESULT_HANDLE_PAGE_CHARS);
		let calls = 0;
		await expect(
			readCodeResultHandle(
				async () => ({
					text,
					nextOffset: ++calls * text.length,
				}),
				"endless",
			),
		).rejects.toThrow(
			"result handle endless exceeds the CLI limit of 10,000,000 JSON characters",
		);
		expect(calls).toBe(501);
	});

	test("reassembles a result across pages without changing its text", async () => {
		const pages = [
			{ text: '{"message":"Keep ', nextOffset: 17 },
			{ text: '\\u001b[2J in the result"}' },
		];
		await expect(
			readCodeResultHandle(async () => pages.shift(), "stored"),
		).resolves.toEqual({ message: "Keep \x1b[2J in the result" });
	});

	test("reports malformed JSON with a clean handle name", async () => {
		await expect(
			readCodeResultHandle(async () => ({ text: "{" }), "broken\x1b[2J"),
		).rejects.toThrow(
			"result handle broken did not reassemble into valid JSON",
		);
	});
});
