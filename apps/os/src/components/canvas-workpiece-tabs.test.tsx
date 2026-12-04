import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import {
	type CanvasDocSelection,
	type CanvasWorkpieceMode,
	canvasDocKey,
} from "@/lib/canvas-search";
import {
	CANVAS_WORKPIECE_PANEL_ID,
	CanvasWorkpieceTabs,
	CanvasWorkpieceViewMenu,
	canvasWorkpieceModeOptions,
	canvasWorkpieceTabId,
} from "./canvas-workpiece-tabs";

const outputs = [
	{ id: "doc-one", title: "Q3 Review", kind: "document" },
	{ id: "doc-two", title: "Q3 Review", kind: "document" },
	{ id: "sheet-one", title: "Q3 Review", kind: "sheet" },
];

function renderTabs(ids = outputs.map(({ id }) => id)) {
	return new DOMParser().parseFromString(
		renderToStaticMarkup(
			<CanvasWorkpieceTabs
				opened={[
					...ids.map((id) => ({ type: "output" as const, id })),
					{ type: "gadget", id: "app-one" },
				]}
				selectedKey="output:doc-one"
				gadgets={[{ id: "app-one", name: "Q3 Review" }]}
				outputs={outputs}
				onClose={() => {}}
				onSelect={() => {}}
			/>,
		),
		"text/html",
	);
}

describe("workpiece tab accessible names", () => {
	it("distinguishes repository sessions belonging to the same Work", () => {
		const opened = [
			{ type: "repository" as const, id: "work", attemptId: "first" },
			{ type: "repository" as const, id: "work", attemptId: "second" },
			{ type: "repository" as const, id: "work-unknown", attemptId: "third" },
		];
		const html = renderToStaticMarkup(
			<CanvasWorkpieceTabs
				opened={opened}
				selectedKey={canvasDocKey(opened[0]!)}
				gadgets={[]}
				outputs={[]}
				repositoryTitles={new Map([["work", "Fix mobile search"]])}
				onClose={() => {}}
				onSelect={() => {}}
			/>,
		);
		const doc = new DOMParser().parseFromString(html, "text/html");
		const tabs = [...doc.querySelectorAll('[role="tab"]')];
		expect(tabs.map((tab) => tab.textContent)).toEqual([
			"Fix mobile search",
			"Fix mobile search",
			"Repository",
		]);
		expect(tabs.map((tab) => tab.getAttribute("aria-label"))).toEqual([
			"Fix mobile search (tab 1)",
			"Fix mobile search (tab 2)",
			"Repository (tab 3)",
		]);
		expect(tabs[0]?.id).not.toBe(tabs[1]?.id);
	});

	it("distinguishes same-titled tabs and close controls by kind and stable identity", () => {
		const doc = renderTabs();
		const tabs = [...doc.querySelectorAll('[role="tab"]')];
		expect(tabs.map((tab) => tab.id)).toEqual([
			"canvas-workpiece-tab-output%3Adoc-one",
			"canvas-workpiece-tab-output%3Adoc-two",
			"canvas-workpiece-tab-output%3Asheet-one",
			"canvas-workpiece-tab-gadget%3Aapp-one",
		]);
		expect(tabs.map((tab) => tab.getAttribute("aria-controls"))).toEqual(
			Array(4).fill(CANVAS_WORKPIECE_PANEL_ID),
		);
		const names = tabs.map((tab) => tab.getAttribute("aria-label"));
		expect(names).toEqual([
			"Q3 Review (Document, doc-one)",
			"Q3 Review (Document, doc-two)",
			"Q3 Review (Sheet, sheet-one)",
			"Q3 Review (App, app-one)",
		]);
		expect(tabs.map((tab) => tab.textContent)).toEqual(
			Array(4).fill("Q3 Review"),
		);
		expect(
			[...doc.querySelectorAll('button:not([role="tab"])')].map((button) =>
				button.getAttribute("aria-label"),
			),
		).toEqual(names.map((name) => `Close ${name}`));
		const remaining = renderTabs(["doc-two"]);
		expect(
			remaining.querySelector('[role="tab"]')?.getAttribute("aria-label"),
		).toBe(names[1]);
	});

	it("creates stable ids for the active panel relationship", () => {
		expect(canvasWorkpieceTabId({ type: "output", id: "doc:one" })).toBe(
			"canvas-workpiece-tab-output%3Adoc%3Aone",
		);
	});

	it("labels unloaded workpieces without exposing undefined metadata", () => {
		const doc = renderTabs(["missing"]);
		expect(doc.querySelector('[role="tab"]')?.getAttribute("aria-label")).toBe(
			"Workpiece (Workpiece, missing)",
		);
	});
});

const keyboardDocs: CanvasDocSelection[] = outputs.map(({ id }) => ({
	type: "output",
	id,
}));

/**
 * A live mount with the selection model the canvas shell drives: selection
 * follows the tab the keys land on, and closing the selected tab selects the
 * neighbour that slides into its place.
 */
function mountTabs() {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	function Harness() {
		const [opened, setOpened] = useState<CanvasDocSelection[]>(keyboardDocs);
		const [selectedKey, setSelectedKey] = useState<string | null>(
			"output:doc-one",
		);
		return (
			<CanvasWorkpieceTabs
				opened={opened}
				selectedKey={selectedKey}
				gadgets={[{ id: "app-one", name: "Q3 Review" }]}
				outputs={outputs}
				onClose={(key) => {
					const index = opened.findIndex((doc) => canvasDocKey(doc) === key);
					const remaining = opened.filter((doc) => canvasDocKey(doc) !== key);
					setOpened(remaining);
					setSelectedKey((current) => {
						if (current !== key) return current;
						const next = remaining[Math.min(index, remaining.length - 1)];
						return next ? canvasDocKey(next) : null;
					});
				}}
				onSelect={(doc) => setSelectedKey(canvasDocKey(doc))}
			/>
		);
	}
	act(() => root.render(<Harness />));
	return {
		container,
		unmount: () => {
			act(() => root.unmount());
			container.remove();
		},
	};
}

/**
 * The Tabs primitive roams the highlight on keydown but applies DOM focus in
 * a queued microtask, so a press is only done once that microtask has run.
 */
async function press(key: string) {
	act(() => {
		document.activeElement?.dispatchEvent(
			new KeyboardEvent("keydown", { bubbles: true, key }),
		);
	});
	await act(async () => {});
}

describe("workpiece tab keyboard operation", () => {
	it("keeps one tab stop and roams it with the arrows, Home and End", async () => {
		const { container, unmount } = mountTabs();
		const tabs = () => [
			...container.querySelectorAll<HTMLElement>('[role="tab"]'),
		];

		// Roving focus: the selected tab is the strip's only Tab stop.
		expect(tabs().map((tab) => tab.tabIndex)).toEqual([0, -1, -1]);
		expect(
			[
				...container.querySelectorAll<HTMLButtonElement>(
					'button:not([role="tab"])',
				),
			].map((button) => button.tabIndex),
		).toEqual([-1, -1, -1]);

		// Arrows wrap around and selection follows focus.
		act(() => tabs()[0]?.focus());
		await press("ArrowLeft");
		expect(document.activeElement).toBe(tabs()[2]);
		expect(tabs()[2]?.getAttribute("aria-selected")).toBe("true");
		expect(tabs().map((tab) => tab.tabIndex)).toEqual([-1, -1, 0]);
		await press("ArrowRight");
		expect(document.activeElement).toBe(tabs()[0]);
		expect(tabs()[0]?.getAttribute("aria-selected")).toBe("true");

		// Home and End jump to the ends.
		await press("End");
		expect(document.activeElement).toBe(tabs()[2]);
		expect(tabs()[2]?.getAttribute("aria-selected")).toBe("true");
		await press("Home");
		expect(document.activeElement).toBe(tabs()[0]);
		expect(tabs()[0]?.getAttribute("aria-selected")).toBe("true");
		unmount();
	});

	it("closes the focused tab on Delete and hands focus to its neighbour", async () => {
		const { container, unmount } = mountTabs();
		const tabs = () => [
			...container.querySelectorAll<HTMLElement>('[role="tab"]'),
		];

		// End lands on the last tab and selects it; Delete closes it.
		act(() => tabs()[0]?.focus());
		await press("End");
		await press("Delete");
		expect(tabs()).toHaveLength(2);
		expect(document.activeElement).toBe(tabs()[1]);
		expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true");
		expect(tabs().map((tab) => tab.tabIndex)).toEqual([-1, 0]);
		unmount();
	});
});

describe("workpiece tab reordering and menu", () => {
	function mount(canRename = false) {
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		const queryClient = new QueryClient();
		function Harness() {
			const [opened, setOpened] = useState<CanvasDocSelection[]>([
				{ type: "output", id: "doc-one" },
				{ type: "output", id: "doc-two" },
				{ type: "output", id: "sheet-one" },
			]);
			return (
				<CanvasWorkpieceTabs
					opened={opened}
					selectedKey="output:doc-one"
					gadgets={[]}
					outputs={outputs}
					rename={
						canRename
							? {
									workspaceId: "workspace",
									itemFor: (doc) => ({
										title: "Q3 Review",
										kindLabel: "Document",
										outputId: doc.id,
									}),
								}
							: undefined
					}
					onClose={() => {}}
					onCloseOthers={(key) =>
						setOpened(opened.filter((doc) => canvasDocKey(doc) === key))
					}
					onMove={(key, beforeKey) => {
						const next = [...opened];
						const from = next.findIndex((doc) => canvasDocKey(doc) === key);
						const to = next.findIndex((doc) => canvasDocKey(doc) === beforeKey);
						const [moved] = next.splice(from, 1);
						next.splice(to, 0, moved!);
						setOpened(next);
					}}
					onSelect={() => {}}
				/>
			);
		}
		act(() =>
			root.render(
				<QueryClientProvider client={queryClient}>
					<Harness />
				</QueryClientProvider>,
			),
		);
		const order = () =>
			[...container.querySelectorAll<HTMLElement>('[role="tab"]')].map((tab) =>
				tab.id.replace("canvas-workpiece-tab-output%3A", ""),
			);
		return {
			container,
			order,
			unmount: () => {
				act(() => root.unmount());
				container.remove();
			},
		};
	}

	it("moves the focused tab with Alt+Shift+Arrow", async () => {
		const view = mount();
		const first = view.container.querySelector<HTMLElement>('[role="tab"]')!;
		act(() => first.focus());
		await act(async () => {
			first.dispatchEvent(
				new KeyboardEvent("keydown", {
					bubbles: true,
					key: "ArrowRight",
					altKey: true,
					shiftKey: true,
				}),
			);
		});
		expect(view.order()).toEqual(["doc-two", "doc-one", "sheet-one"]);
		view.unmount();
	});

	it("moves a tab onto another by drag and drop", async () => {
		const view = mount();
		const tabs = [
			...view.container.querySelectorAll<HTMLElement>(".canvas-workpiece-tab"),
		];
		const data = { effectAllowed: "", dropEffect: "", setData() {} };
		const fire = (node: HTMLElement, type: string) => {
			const event = new Event(type, { bubbles: true, cancelable: true });
			Object.defineProperty(event, "dataTransfer", { value: data });
			node.dispatchEvent(event);
		};
		await act(async () => {
			fire(tabs[2]!, "dragstart");
			fire(tabs[0]!, "dragover");
			fire(tabs[0]!, "drop");
		});
		expect(view.order()).toEqual(["sheet-one", "doc-one", "doc-two"]);
		view.unmount();
	});

	it("closes the other tabs from the right-click menu", async () => {
		const view = mount();
		const tab = view.container.querySelectorAll<HTMLElement>(
			".canvas-workpiece-tab",
		)[1]!;
		await act(async () => {
			tab.dispatchEvent(
				new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
			);
		});
		const entry = [
			...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
		].find((node) => node.textContent === "Close other tabs");
		expect(entry).toBeDefined();
		await act(async () => entry!.click());
		expect(view.order()).toEqual(["doc-two"]);
		view.unmount();
	});

	it("focuses Rename from the keyboard menu and keeps composing Enter in the field", async () => {
		const view = mount(true);
		const tab = view.container.querySelector<HTMLElement>('[role="tab"]')!;
		act(() => tab.focus());
		act(() => {
			tab.dispatchEvent(
				new KeyboardEvent("keydown", {
					key: "F10",
					shiftKey: true,
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		const rename = [
			...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
		].find((item) => item.textContent === "Rename")!;
		await act(async () => rename.click());
		await act(async () => {
			await new Promise<void>((resolve) =>
				requestAnimationFrame(() => resolve()),
			);
		});
		const field = view.container.querySelector("input")!;
		expect(document.activeElement).toBe(field);
		expect(field.selectionEnd).toBe(field.value.length);
		expect(
			field.closest(".canvas-workpiece-tab")?.hasAttribute("draggable"),
		).toBe(false);
		act(() => {
			field.value = "Discard this";
			field.dispatchEvent(
				new KeyboardEvent("keydown", {
					key: "Enter",
					isComposing: true,
					bubbles: true,
				}),
			);
		});
		expect(document.activeElement).toBe(field);
		await press("Escape");
		const restored = view.container.querySelector('[role="tab"]');
		expect(document.activeElement).toBe(restored);
		expect(restored?.textContent).toBe("Q3 Review");
		view.unmount();
	});
});

describe("workpiece view menu (phone)", () => {
	it("names the view on screen and switches views from one button", async () => {
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		const picked: CanvasWorkpieceMode[] = [];
		function Harness() {
			const [mode, setMode] = useState<CanvasWorkpieceMode>("workpiece");
			return (
				<CanvasWorkpieceViewMenu
					draftCount={2}
					onValueChange={(next) => {
						picked.push(next);
						setMode(next);
					}}
					options={canvasWorkpieceModeOptions(
						{ type: "gadget", id: "doc-editor" },
						null,
						2,
						mode,
						"document",
					)}
					value={mode}
				/>
			);
		}
		await act(async () => root.render(<Harness />));
		const button = container.querySelector<HTMLElement>("button")!;
		expect(button.getAttribute("aria-label")).toBe(
			"View: Doc, 2 drafts in Code",
		);
		await act(async () => button.click());
		const items = [
			...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
		];
		expect(items.map((item) => item.textContent?.replace(/\d/g, ""))).toEqual([
			"Doc",
			"Code",
			"Connections",
		]);
		expect(items[0]?.getAttribute("aria-checked")).toBe("true");
		await act(async () => items[2]!.click());
		expect(picked).toEqual(["connections"]);
		expect(button.getAttribute("aria-label")).toBe(
			"View: Connections, 2 drafts in Code",
		);
		await act(async () => root.unmount());
		container.remove();
	});
});
