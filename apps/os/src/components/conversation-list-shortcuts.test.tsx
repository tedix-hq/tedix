import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ConversationListView } from "./conversation-list";

it.each([
	["MacIntel", true, "Meta", { metaKey: true }],
	["Win32", true, "Control", { ctrlKey: true }],
	["MacIntel", false, "Meta", { metaKey: true }],
] as const)(
	"navigates in displayed order and reserves numbers for Desktop (%s, %s)",
	(platform, desktop, modifier, modifiers) => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const platformMock = vi
			.spyOn(navigator, "platform", "get")
			.mockReturnValue(platform);
		const html = document.documentElement;
		if (desktop) html.dataset.desktopApp = "";
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		const onSelect = vi.fn();
		const recent = { id: "recent", title: "Recent chat", at: "2026-12-28" };
		const pinned = {
			id: "pinned",
			title: "Pinned chat",
			at: "2026-12-27",
			pinned: true,
		};
		const press = (
			key: string,
			options: KeyboardEventInit = {},
			type = "keydown",
		) => {
			const event = new KeyboardEvent(type, {
				key,
				bubbles: true,
				cancelable: true,
				...options,
			});
			act(() => host.dispatchEvent(event));
			return event.defaultPrevented;
		};
		const numbers = () =>
			Array.from(host.querySelectorAll("kbd"), (hint) => hint.textContent);
		try {
			act(() =>
				root.render(
					<ConversationListView
						chatShortcuts
						activeId="recent"
						rows={[recent, pinned]}
						onSelect={onSelect}
						selectionActions={() => []}
					/>,
				),
			);
			press(modifier, modifiers);
			expect(numbers()).toEqual(desktop ? ["1", "2"] : []);
			expect(press("1", modifiers)).toBe(desktop);
			expect(onSelect.mock.calls).toEqual(desktop ? [["pinned"]] : []);
			press(modifier, {}, "keyup");
			expect(numbers()).toEqual([]);
			onSelect.mockClear();
			const recentButton = host.querySelector<HTMLButtonElement>(
				'[data-conversation-id="recent"] button',
			)!;
			act(() =>
				recentButton.dispatchEvent(
					new MouseEvent("click", { bubbles: true, ...modifiers }),
				),
			);
			expect(recentButton.getAttribute("aria-pressed")).toBe("true");
			press("ArrowUp", { altKey: true, shiftKey: true, repeat: true });
			expect(onSelect).not.toHaveBeenCalled();
			expect(press("ArrowUp", { altKey: true, shiftKey: true })).toBe(true);
			expect(onSelect).toHaveBeenCalledWith("pinned");
			expect(recentButton.hasAttribute("aria-pressed")).toBe(false);
			expect(press("ArrowDown", { altKey: true, shiftKey: true })).toBe(false);
		} finally {
			act(() => root.unmount());
			host.remove();
			delete html.dataset.desktopApp;
			platformMock.mockRestore();
			vi.unstubAllGlobals();
		}
	},
);

it.each(["pointer", "keyboard"])(
	"runs a chat's current actions from the %s menu although its row looks the same",
	async (source) => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		const draw = (run: (name: string) => void) =>
			act(() =>
				root.render(
					<ConversationListView
						activeId={null}
						onSelect={(id) => run(`open ${id}`)}
						rows={Array.from({ length: 60 }, (_, index) => ({
							id: `chat-${index}`,
							title: `Chat ${index}`,
							at: "2026-12-28",
							actions: [
								{
									label: "Archive",
									icon: null,
									onSelect: () => run(`archive ${index}`),
								},
							],
						}))}
					/>,
				),
			);
		const before = vi.fn();
		const now = vi.fn();
		try {
			draw(before);
			draw(now);
			// The last row is past the first screenful.
			const row = host.querySelector('[data-conversation-id="chat-59"]')!;
			act(() => row.querySelector("button")!.click());
			await act(async () => {
				row.querySelector("button")!.dispatchEvent(
					source === "keyboard"
						? new KeyboardEvent("keydown", {
								key: "F10",
								shiftKey: true,
								bubbles: true,
								cancelable: true,
							})
						: new MouseEvent("contextmenu", {
								bubbles: true,
								cancelable: true,
							}),
				);
			});
			const archive = [
				...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
			].find((item) => item.textContent === "Archive")!;
			// Lifting the finger that opened the menu clicks what appeared under it.
			act(() => {
				archive.dispatchEvent(
					new MouseEvent("click", { bubbles: true, detail: 1 }),
				);
			});
			expect(now.mock.calls).toEqual([["open chat-59"]]);
			act(() => archive.click());
			expect(now.mock.calls).toEqual([["open chat-59"], ["archive 59"]]);
			expect(before).not.toHaveBeenCalled();
		} finally {
			act(() => root.unmount());
			host.remove();
			vi.unstubAllGlobals();
		}
	},
);
