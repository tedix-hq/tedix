import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { ChatModelPicker } from "@/components/chat-model-picker";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const fast = { ref: "fast", label: "Fast" };
const deep = { ref: "deep", label: "Deep" };

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
});

async function render(node: React.ReactNode) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root.render(node));
	return host.querySelector<HTMLButtonElement>("button")!;
}

async function key(target: EventTarget, keyName: string) {
	await act(async () => {
		target.dispatchEvent(
			new KeyboardEvent("keydown", {
				key: keyName,
				bubbles: true,
				cancelable: true,
			}),
		);
	});
}

it("reads Auto and opens no menu when nothing is selectable", async () => {
	const button = await render(
		<ChatModelPicker
			models={[]}
			choices={[]}
			selectedRef={null}
			onSelect={vi.fn()}
		/>,
	);
	expect(button.textContent).toBe("Auto");
	expect(button.disabled).toBe(true);
	await act(async () => button.click());
	expect(document.querySelector('[role="menu"]')).toBeNull();
});

it("names the selected model and marks it as a checked radio item", async () => {
	const onSelect = vi.fn();
	const button = await render(
		<ChatModelPicker
			models={[fast, deep]}
			choices={[fast, deep]}
			selectedRef="deep"
			onSelect={onSelect}
		/>,
	);
	expect(button.textContent).toBe("Deep");
	await act(async () => button.click());
	const items = [
		...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
	];
	expect(items.map((item) => item.textContent)).toEqual(["Fast", "Deep"]);
	expect(items.map((item) => item.getAttribute("aria-checked"))).toEqual([
		"false",
		"true",
	]);
	expect(items[0]!.querySelector("svg")).toBeNull();
	expect(items[1]!.querySelector("svg")).not.toBeNull();
	await act(async () => items[0]!.click());
	expect(onSelect).toHaveBeenCalledExactlyOnceWith("fast");
	expect(document.querySelector('[role="menu"]')).toBeNull();
});

it("keeps the order the administrator published", async () => {
	const auto = { ref: "cloudflare/auto", label: "Auto" };
	const button = await render(
		<ChatModelPicker
			models={[fast, deep, auto]}
			choices={[fast, deep, auto]}
			selectedRef="cloudflare/auto"
			onSelect={vi.fn()}
		/>,
	);
	expect(button.textContent).toBe("Auto");
	await act(async () => button.click());
	expect(
		[...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].map(
			(item) => item.textContent,
		),
	).toEqual(["Fast", "Deep", "Auto"]);
});

it("supports keyboard selection and returns focus to the trigger on Escape", async () => {
	const onSelect = vi.fn();
	const button = await render(
		<ChatModelPicker
			models={[fast, deep]}
			choices={[fast, deep]}
			selectedRef="deep"
			onSelect={onSelect}
		/>,
	);
	await act(async () => button.focus());
	await act(async () => button.click());
	const menu = document.querySelector<HTMLElement>('[role="menu"]');
	expect(menu).not.toBeNull();
	await key(menu!, "ArrowDown");
	const highlighted = document.activeElement as HTMLElement;
	expect(highlighted.getAttribute("role")).toBe("menuitemradio");
	const target =
		highlighted.textContent === "Fast"
			? highlighted
			: (await key(highlighted, "ArrowUp"),
				document.activeElement as HTMLElement);
	expect(target.getAttribute("role")).toBe("menuitemradio");
	expect(target.textContent).toBe("Fast");
	await key(target, "Enter");
	expect(onSelect).toHaveBeenCalledExactlyOnceWith("fast");
	expect(document.querySelector('[role="menu"]')).toBeNull();

	await act(async () => button.click());
	const reopened = document.querySelector<HTMLElement>('[role="menu"]');
	expect(reopened).not.toBeNull();
	await key(reopened!, "ArrowDown");
	expect((document.activeElement as HTMLElement).getAttribute("role")).toBe(
		"menuitemradio",
	);
	await key(document.activeElement!, "Escape");
	expect(document.querySelector('[role="menu"]')).toBeNull();
	expect(document.activeElement).toBe(button);
});
