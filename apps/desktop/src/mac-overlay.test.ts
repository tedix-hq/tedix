import { expect, jest, test } from "bun:test";
import { MAX_DRAWING_POINTS } from "@tedix/api-contract/utils/mac-control";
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
	const overlay = macOverlay(Fake as never, true, () => true);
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

test("strokes play back for a bounded time and stop when told", async () => {
	jest.useFakeTimers();
	try {
		let reduced = false;
		let paints = 0;
		windows.length = 0;
		const overlay = macOverlay(Fake as never, true, () => reduced);
		const points = () =>
			windows
				.at(-1)!
				.find("s")
				?.getAttribute("points")
				?.split(" ")
				.map((pair) => pair.split(",").map(Number)) ?? [];
		const pass = async (ms: number) => {
			for (let t = 0; t < ms; t += 16) {
				jest.advanceTimersByTime(16);
				for (let i = 0; i < 4; i++) await Promise.resolve();
			}
		};
		// The longest a stroke can be: every allowed point, corner to corner.
		const zigzag = {
			kind: "polyline",
			id: "s",
			points: Array.from({ length: MAX_DRAWING_POINTS }, (_, i) => ({
				x: i % 2 ? 1999 : 0,
				y: i % 2 ? 999 : 0,
			})),
		};
		const draw = async (command: unknown) => {
			overlay.draw(display, [command], picture);
			const panel = windows.at(-1)!;
			if (!Object.hasOwn(panel, "counted")) {
				const run = panel.webContents.executeJavaScript;
				panel.webContents.executeJavaScript = async (script) => {
					paints++;
					await run(script);
				};
				Object.assign(panel, { counted: true });
			}
			await pass(16);
		};
		await draw(zigzag);
		await pass(300);
		const early = points().length;
		await pass(300);
		expect(points().length).toBeGreaterThan(early);
		await pass(700);
		const whole = points().length;
		expect(points().at(-1)).toEqual([999.5, 499.5]);
		// Finished: no more frames, and the same stroke is not played again.
		let at = paints;
		await pass(500);
		expect(paints).toBe(at);
		await draw(zigzag);
		expect(points()).toHaveLength(whole);

		reduced = true;
		await draw({ ...zigzag, id: "s", points: zigzag.points.slice(0, 20) });
		expect(points().at(-1)).toEqual([999.5, 499.5]);
		at = paints;
		await pass(500);
		expect(paints).toBe(at);
		reduced = false;

		for (const end of [
			() => overlay.draw(display, [{ kind: "remove", id: "s" }], picture),
			() => overlay.draw(display, [{ kind: "clear" }], picture),
			() => overlay.stop(),
			() => overlay.close(),
		]) {
			await draw(zigzag);
			await pass(300);
			end();
			await pass(16);
			at = paints;
			await pass(1500);
			expect(paints).toBe(at);
			expect(jest.getTimerCount()).toBe(0);
			overlay.draw(display, [{ kind: "clear" }], picture);
		}
	} finally {
		jest.useRealTimers();
	}
});
