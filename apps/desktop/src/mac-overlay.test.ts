import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { macOverlay } from "./mac-overlay";

const display = {
	id: 1,
	bounds: { x: -1000, y: 0, width: 1000, height: 500 },
};
const picture = { width: 2000, height: 1000 };
const windows: Fake[] = [];

class Fake {
	page = new Window();
	destroyed = false;
	ignoresMouse = false;
	calls: unknown[][] = [];
	webContents = {
		executeJavaScript: async (script: string) => {
			new Function("document", script)(this.page.document);
		},
	};
	constructor(readonly options: Record<string, unknown>) {
		windows.push(this);
	}
	setContentProtection = (on: boolean) => this.calls.push(["protect", on]);
	setIgnoreMouseEvents = (on: boolean) => (this.ignoresMouse = on);
	setAlwaysOnTop = (...args: unknown[]) => this.calls.push(["top", ...args]);
	setVisibleOnAllWorkspaces = () => {};
	setBounds = () => {};
	showInactive = () => {};
	loadURL = async () => {};
	isDestroyed = () => this.destroyed;
	destroy = () => (this.destroyed = true);
	find = (id: string) => this.page.document.querySelector(`[data-id="${id}"]`);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("the overlay shows every kind, replaces by id and takes no input", async () => {
	const overlay = macOverlay(Fake as never, true);
	const box = { x: 100, y: 100, x2: 300, y2: 200 };
	overlay.draw(
		display,
		[
			{ kind: "box", id: "box", ...box },
			{ kind: "fill", id: "fill", ...box },
			{ kind: "rect", id: "rect", ...box },
			{ kind: "platter", id: "platter", ...box },
			{ kind: "line", id: "line", ...box },
			{ kind: "circle", id: "circle", x: 400, y: 400, radius: 40 },
			{
				kind: "arc",
				id: "arc",
				x: 400,
				y: 400,
				radius: 40,
				startAngle: 0,
				endAngle: 90,
			},
			{
				kind: "polyline",
				id: "poly",
				points: [
					{ x: 0, y: 0 },
					{ x: 200, y: 100 },
				],
			},
		],
		picture,
	);
	const markup = `<img src=x onerror="alert(1)">&`;
	overlay.draw(
		display,
		[{ kind: "label", id: "label", x: 20, y: 40, text: markup }],
		picture,
	);
	await settle();

	expect(windows).toHaveLength(1);
	const [panel] = windows as [Fake];
	expect(panel.options).toMatchObject({
		type: "panel",
		focusable: false,
		transparent: true,
	});
	expect(panel.ignoresMouse).toBe(true);
	expect(panel.calls).toContainEqual(["protect", true]);
	expect(panel.calls).toContainEqual(["top", true, "screen-saver"]);
	expect(
		["box", "fill", "rect", "platter", "line", "circle", "arc", "poly"].map(
			(id) => panel.find(id)?.localName,
		),
	).toEqual([
		"rect",
		"rect",
		"rect",
		"rect",
		"line",
		"circle",
		"path",
		"polyline",
	]);
	// Picture pixels become the panel's points.
	expect(panel.find("box")?.getAttribute("x")).toBe("50");
	expect(panel.find("poly")?.getAttribute("points")).toBe("0,0 100,50");
	// Model text stays text.
	expect(panel.page.document.querySelector("img")).toBeNull();
	expect(panel.find("label")?.textContent?.replaceAll(" ", "")).toBe(
		markup.replaceAll(" ", ""),
	);

	overlay.draw(
		display,
		[
			{ kind: "circle", id: "box", x: 10, y: 10, radius: 4 },
			{ kind: "remove", id: "fill" },
			{ kind: "script", id: "no" },
		],
		picture,
	);
	await settle();
	expect(panel.find("box")?.localName).toBe("circle");
	expect(panel.page.document.querySelectorAll("[data-id]")).toHaveLength(8);

	// Another display has a panel of its own, and the same id stays apart.
	overlay.draw(
		{ id: 2, bounds: { x: 0, y: 0, width: 800, height: 600 } },
		[{ kind: "line", id: "box", ...box }],
		picture,
	);
	await settle();
	expect(windows).toHaveLength(2);
	expect(panel.find("box")?.localName).toBe("circle");

	overlay.draw(display, [{ kind: "clear" }], picture);
	expect(windows.map((one) => one.destroyed)).toEqual([true, true]);
	overlay.close();
	overlay.draw(display, [{ kind: "rect", id: "late", ...box }], picture);
	expect(windows).toHaveLength(2);
});
