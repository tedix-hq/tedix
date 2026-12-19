import { afterEach, describe, expect, it } from "vite-plus/test";
import { isTypingEvent } from "./keyboard";

function typingFrom(html: string): boolean {
	document.body.innerHTML = html;
	const target = document.body.firstElementChild as HTMLElement;
	let result: boolean | undefined;
	target.addEventListener("keydown", (event) => {
		result = isTypingEvent(event);
	});
	target.dispatchEvent(new KeyboardEvent("keydown", { key: "j" }));
	if (result === undefined) throw new Error("keydown was not dispatched");
	return result;
}

describe("isTypingEvent", () => {
	afterEach(() => {
		document.body.innerHTML = "";
	});

	it("keeps page shortcuts on for inputs that take no typing", () => {
		for (const type of ["checkbox", "radio", "range", "button", "submit"]) {
			expect(typingFrom(`<input type="${type}">`), type).toBe(false);
		}
	});

	it("treats text-entry inputs as typing", () => {
		expect(typingFrom("<input>")).toBe(true);
		expect(typingFrom('<input type="text">')).toBe(true);
		expect(typingFrom('<input type="search">')).toBe(true);
		expect(typingFrom("<textarea></textarea>")).toBe(true);
	});
});
