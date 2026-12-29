import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { installOsVersionChecks } from "./os-version";
import { hasUnsavedOsInput, trackOsInput } from "./reload-safety";

const dispose: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of dispose.splice(0)) cleanup();
	document.body.replaceChildren();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function setup() {
	const fetchVersion = vi
		.fn()
		.mockResolvedValue(new Response(JSON.stringify({ sha: "b".repeat(40) })));
	const notify = vi.fn();
	dispose.push(
		installOsVersionChecks({ buildSha: "a".repeat(40), fetchVersion, notify })
			.stop,
	);
	return { fetchVersion, notify };
}

describe("OS version checks", () => {
	it("ignores unchanged versions, HTML fallbacks and network failures and tries again", async () => {
		vi.useFakeTimers();
		const { fetchVersion, notify } = setup();
		fetchVersion
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ sha: "a".repeat(40) })),
			)
			.mockResolvedValueOnce(new Response("<html>"))
			.mockRejectedValueOnce(new Error("offline"));
		for (let attempt = 0; attempt < 4; attempt++) {
			window.dispatchEvent(new Event("focus"));
			await vi.advanceTimersByTimeAsync(0);
		}
		expect(notify).toHaveBeenCalledTimes(1);
	});
});

describe("reload input safety", () => {
	it.each([
		["input", "readOnly"],
		["input", "disabled"],
		["textarea", "readOnly"],
		["textarea", "disabled"],
	] as const)("ignores a filled %s when %s is set", (tag, flag) => {
		const field = document.createElement(tag);
		field.value = "prefilled value";
		field[flag] = true;
		document.body.append(field);

		expect(hasUnsavedOsInput(document)).toBe(false);
	});

	it("does not treat a typed search word as unsaved work", () => {
		dispose.push(trackOsInput(document));
		const search = document.createElement("input");
		search.type = "search";
		search.value = "invoice";
		document.body.append(search);
		search.dispatchEvent(new Event("input", { bubbles: true }));
		search.remove();
		expect(hasUnsavedOsInput(document)).toBe(false);
	});

	it("counts a dropdown only once its choice was changed", () => {
		dispose.push(trackOsInput(document));
		const choice = document.createElement("input");
		choice.setAttribute("aria-hidden", "true");
		choice.tabIndex = -1;
		choice.value = "all";
		document.body.append(choice);
		expect(hasUnsavedOsInput(document)).toBe(false);
		document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		expect(hasUnsavedOsInput(document)).toBe(false);
		choice.value = "mine";
		expect(hasUnsavedOsInput(document)).toBe(true);
	});

	it("protects restored drafts and edits even after their editor unmounts", () => {
		dispose.push(trackOsInput(document));
		expect(hasUnsavedOsInput(document)).toBe(false);
		const textarea = document.createElement("textarea");
		textarea.value = "restored draft";
		document.body.append(textarea);
		expect(hasUnsavedOsInput(document)).toBe(true);
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
		textarea.remove();
		expect(hasUnsavedOsInput(document)).toBe(true);
		// A sent message empties the box; leaving the page then loses nothing.
		textarea.value = "";
		expect(hasUnsavedOsInput(document)).toBe(false);
	});
});
