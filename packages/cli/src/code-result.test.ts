import { describe, expect, test } from "bun:test";
import {
	CODE_RESULT_HANDLE_PAGE_CHARS,
	innerFailureMessage,
	readCodeResultHandle,
} from "./code-result";

describe("innerFailureMessage", () => {
	test("strips terminal escapes from tool names and errors", () => {
		const message = innerFailureMessage([
			{ tool: "work.\x1b[2Jread", error: "\x1b[2JCould not read" },
		]);
		expect(message).not.toContain("\x1b");
		expect(message).toMatch(/work\.read.*Could not read/);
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
		).rejects.toThrow(/limit of [\d,]+ JSON characters/);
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

	test("joins pages read together, also when the gateway returns short ones", async () => {
		const value = { rows: Array.from({ length: 9_000 }, (_, i) => `row ${i}`) };
		const stored = JSON.stringify(value);
		let open = 0;
		let most = 0;
		const read = readCodeResultHandle(async (source) => {
			const [offset, limit] = ["offset", "limit"].map((key) =>
				Number(new RegExp(`"?${key}"?:\\s*(\\d+)`).exec(source)![1]),
			) as [number, number];
			most = Math.max(most, ++open);
			await Bun.sleep(offset % 7);
			open--;
			const granted = offset === 0 ? 11_000 : 9_000 + (offset % 900);
			const end = Math.min(offset + limit, offset + granted, stored.length);
			return {
				text: stored.slice(offset, end),
				total: stored.length,
				...(end < stored.length ? { nextOffset: end } : {}),
			};
		}, "stored");
		await expect(read).resolves.toEqual(value);
		expect(most).toBeGreaterThan(1);
	});

	test("reports malformed JSON with a clean handle name", async () => {
		await expect(
			readCodeResultHandle(async () => ({ text: "{" }), "broken\x1b[2J"),
		).rejects.toThrow(/^[^\x1b]*\bbroken\b[^\x1b]*JSON[^\x1b]*$/);
	});
});
