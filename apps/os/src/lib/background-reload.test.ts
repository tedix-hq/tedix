import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
	canReloadUnseen,
	holdReload,
	installBackgroundReload,
} from "./background-reload";

const MINUTE = 60_000;
let hidden = true;
let stop: (() => void) | undefined;

beforeEach(() => {
	vi.useFakeTimers();
	hidden = true;
	vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
	document.body.innerHTML = '<main class="route-content"></main>';
	window.sessionStorage.clear();
});
afterEach(() => {
	stop?.();
	document.body.replaceChildren();
	document.documentElement.removeAttribute("data-tedix-person-browser");
	vi.restoreAllMocks();
	vi.useRealTimers();
});

function show(visible: boolean) {
	hidden = !visible;
	document.dispatchEvent(new Event("visibilitychange"));
}

it("reloads a window hidden for half an hour, once per version and not again for hours", async () => {
	const reload = vi
		.spyOn(window.location, "reload")
		.mockImplementation(() => {});
	let sha: string | undefined = "b".repeat(40);
	stop = installBackgroundReload({
		newerVersion: async () => sha,
		mayReload: canReloadUnseen,
	});
	await vi.advanceTimersByTimeAsync(20 * MINUTE);
	// Someone looked in between, so the half hour starts again.
	show(true);
	show(false);
	await vi.advanceTimersByTimeAsync(25 * MINUTE);
	expect(reload).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(10 * MINUTE);
	expect(reload).toHaveBeenCalledTimes(1);
	// The page came back old, or another version followed at once.
	await vi.advanceTimersByTimeAsync(10 * MINUTE);
	sha = "c".repeat(40);
	await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);
	expect(reload).toHaveBeenCalledTimes(1);
	await vi.advanceTimersByTimeAsync(60 * MINUTE);
	expect(reload).toHaveBeenCalledTimes(2);
	await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
	expect(reload).toHaveBeenCalledTimes(2);
	// Without an answer from the server the page stays.
	sha = undefined;
	await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
	expect(reload).toHaveBeenCalledTimes(2);
});

it("stays when a reload would be seen or lose something", () => {
	expect(canReloadUnseen()).toBe(true);
	hidden = false;
	expect(canReloadUnseen()).toBe(false);
	hidden = true;

	const blocked = (html: string) => {
		const extra = document.createElement("div");
		extra.innerHTML = html;
		document.body.append(extra);
		// This DOM lays nothing out; give what was added a size.
		for (const element of extra.querySelectorAll<HTMLElement>("*")) {
			element.style.visibility = "visible";
			element.getClientRects = () => [{}] as unknown as DOMRectList;
		}
		const answer = !canReloadUnseen();
		extra.remove();
		return answer;
	};
	expect(blocked("<textarea>draft</textarea>")).toBe(true);
	expect(blocked("<iframe data-os-reload-safe></iframe>")).toBe(true);
	expect(blocked('<div role="dialog">Rename</div>')).toBe(true);
	expect(blocked('<p data-streaming="true">Half a rep</p>')).toBe(true);
	expect(blocked('<ul class="workspace-chat-composer-files"></ul>')).toBe(true);
	expect(blocked("<p>Text</p>")).toBe(false);
	// The notice about the new version is itself a dialog.
	expect(
		blocked('<div role="dialog"><h2 data-toast-title>New</h2></div>'),
	).toBe(false);

	const release = holdReload();
	expect(canReloadUnseen()).toBe(false);
	release();

	const root = document.documentElement;
	const tabs = "data-tedix-person-browser";
	root.setAttribute(tabs, JSON.stringify({ tabs: [], selected: null }));
	expect(canReloadUnseen()).toBe(true);
	root.setAttribute(tabs, JSON.stringify({ tabs: [{ key: 1 }] }));
	expect(canReloadUnseen()).toBe(false);
	root.removeAttribute(tabs);

	const object = (event: Event) => event.preventDefault();
	window.addEventListener("beforeunload", object);
	expect(canReloadUnseen()).toBe(false);
	window.removeEventListener("beforeunload", object);
	expect(canReloadUnseen()).toBe(true);
});
