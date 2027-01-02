import {
	MAX_DRAWING_POINTS,
	screenEvidence,
} from "@tedix/api-contract/utils/mac-control";
import { expect, jest, test } from "bun:test";
import { Window } from "happy-dom";
import { macOverlay, ring } from "./mac-overlay";
import { macTaskContext } from "./mac-task-context";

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
	visible = false;
	bounds?: { x: number; y: number; width: number; height: number };
	/** Set while the erase control waits to be pressed. */
	press?: () => void;
	webContents = {
		executeJavaScript: (script: string) =>
			new Promise<unknown>((done) => {
				if (script.startsWith("new Promise")) this.press = () => done(1);
				else done(new Function("document", script)(this.page.document));
			}),
	};
	constructor(readonly options: Record<string, unknown>) {
		windows.push(this);
	}
	setContentProtection = (on: boolean) => this.calls.push(["protect", on]);
	setIgnoreMouseEvents = (on: boolean) => (this.ignoresMouse = on);
	setAlwaysOnTop = (...args: unknown[]) => this.calls.push(["top", ...args]);
	setVisibleOnAllWorkspaces = () => {};
	setBounds = (bounds: Fake["bounds"]) => (this.bounds = bounds);
	showInactive = () => (this.visible = true);
	hide = () => (this.visible = false);
	loadURL = async () => {};
	isDestroyed = () => this.destroyed;
	destroy = () => (this.destroyed = true);
	find = (id: string) => this.page.document.querySelector(`[data-id="${id}"]`);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Longer than one look at the pointer. */
const looked = () => new Promise((resolve) => setTimeout(resolve, 200));

function fakeScreens() {
	const listeners = new Map<string, (...args: unknown[]) => void>();
	return {
		listeners,
		// Away from every drawing until a test moves it.
		cursor: { x: 5000, y: 5000 },
		getCursorScreenPoint() {
			return this.cursor;
		},
		on: (event: string, listener: (...args: unknown[]) => void) =>
			listeners.set(event, listener),
		off: (event: string) => listeners.delete(event),
	};
}

test("the overlay shows every kind, replaces by id and takes no input", async () => {
	const overlay = macOverlay(Fake as never, true, fakeScreens(), {
		still: () => true,
	});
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
		const overlay = macOverlay(Fake as never, true, fakeScreens(), {
			still: () => reduced,
		});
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
			overlay.draw(display, [{ kind: "clear" }], picture);
			// Nothing shown: no frames and no look at the pointer.
			expect(jest.getTimerCount()).toBe(0);
		}
	} finally {
		jest.useRealTimers();
	}
});

const box = (id: string, x: number) => ({
	kind: "box",
	id,
	x,
	y: 100,
	x2: x + 100,
	y2: 200,
});
const label = {
	kind: "label",
	id: "note",
	x: 600,
	y: 300,
	text: "Press\nhere",
};
const same = { width: 1000, height: 500 };
const ids = (panel: Fake) =>
	[...panel.page.document.querySelectorAll("[data-id]")].map((one) =>
		one.getAttribute("data-id"),
	);

test("the person erases one drawing or all, and the planner is told", async () => {
	windows.length = 0;
	const screens = fakeScreens();
	const counts: number[] = [];
	let busy = false;
	const overlay = macOverlay(Fake as never, true, screens, {
		busy: () => busy,
		changed: (count) => counts.push(count),
	});
	const first = overlay.stamp("a");
	overlay.draw(
		display,
		[box("save", 100), box("send", 400), label],
		same,
		display.bounds,
		first,
	);
	await looked();
	const [panel] = windows as [Fake];
	// No control until the pointer is on a drawing.
	expect(windows).toHaveLength(1);

	// The display starts at -1000, so this is on the first box.
	screens.cursor = { x: -850, y: 150 };
	await looked();
	const control = windows[1]!;
	expect(control.visible).toBe(true);
	expect(control.options).toMatchObject({ focusable: false, width: 22 });
	// Only the control takes the mouse.
	expect([panel.ignoresMouse, control.ignoresMouse]).toEqual([true, false]);
	expect(control.bounds).toEqual({ x: -811, y: 89, width: 22, height: 22 });
	expect(overlay.owns({ x: -800, y: 100 })).toBe(true);
	expect(overlay.owns({ x: -850, y: 150 })).toBe(false);

	// Never where Tedix's own click could land.
	busy = true;
	await looked();
	expect(control.visible).toBe(false);
	busy = false;
	await looked();

	control.press!();
	await settle();
	expect(ids(panel)).toEqual(["send", "note"]);
	expect(control.visible).toBe(false);
	// The reply to the same picture does not bring it back.
	overlay.draw(display, [box("save", 100)], same, display.bounds, first);
	await settle();
	expect(ids(panel)).toEqual(["send", "note"]);

	const memory = macTaskContext(undefined);
	const context = () =>
		JSON.stringify(
			screenEvidence({
				task: "t",
				frame: "f",
				width: 10,
				height: 10,
				teach: false,
				timeline: memory.snapshot("f"),
			}),
		);
	overlay.tell(memory);
	expect(context()).toContain("erased your drawing, the box with id “save”");

	const late = overlay.stamp("a");
	overlay.eraseAll();
	expect(panel.destroyed).toBe(true);
	expect(counts.at(-1)).toBe(0);
	overlay.tell(memory);
	expect(context()).toContain("erased all your drawings");
	overlay.draw(display, [box("late", 100)], same, display.bounds, late);
	expect(windows).toHaveLength(2);

	overlay.close();
	expect(control.destroyed).toBe(true);
	expect(screens.listeners.size).toBe(0);
});

test("outdated replies draw nothing, and drawings end with their task", async () => {
	windows.length = 0;
	const screens = fakeScreens();
	let count = 0;
	const overlay = macOverlay(Fake as never, true, screens, {
		changed: (shown) => (count = shown),
	});
	const draw = (id: string, since: ReturnType<typeof overlay.stamp>) => {
		overlay.draw(display, [box(id, 100)], same, display.bounds, since);
		return count;
	};

	// A newer picture replaces the one a reply was planned from.
	const old = overlay.stamp("a");
	const current = overlay.stamp("a");
	expect(draw("old", old)).toBe(0);
	expect(draw("one", current)).toBe(1);

	// The person's input keeps what is shown and stops what was on its way.
	overlay.interrupt();
	expect(draw("two", current)).toBe(1);
	expect(draw("two", overlay.stamp("a"))).toBe(2);

	// The last reply's drawings are the answer; a later one without any ends them.
	overlay.finish();
	expect(count).toBe(2);
	overlay.stamp("a");
	overlay.finish();
	expect(count).toBe(0);

	// Cancel.
	const cancelled = overlay.stamp("a");
	draw("one", cancelled);
	overlay.clear();
	expect([count, draw("two", cancelled)]).toEqual([0, 0]);

	// Another task.
	draw("one", overlay.stamp("a"));
	overlay.stamp("b");
	expect(count).toBe(0);

	// A Dock that hides moves nothing; a changed display ends them all.
	const before = overlay.stamp("b");
	draw("one", before);
	screens.listeners.get("display-metrics-changed")!({}, display, ["workArea"]);
	expect(count).toBe(1);
	screens.listeners.get("display-metrics-changed")!({}, display, ["bounds"]);
	expect([count, draw("two", before)]).toEqual([0, 0]);

	overlay.close();
});

test("markers and ink stay when model drawings clear or the picture changes", async () => {
	windows.length = 0;
	const overlay = macOverlay(Fake as never, true, fakeScreens());
	const dot = { x: -900, y: 50, width: 36, height: 36 };
	overlay.mark(display, "1", dot, ring("#7951d6"));
	overlay.draw(
		display,
		[{ kind: "circle", id: "c", x: 10, y: 10, radius: 4 }],
		picture,
	);
	overlay.ink(display);
	await settle();
	const [panel] = windows as [Fake];
	const pad = () => panel.page.document.getElementById("ink");
	const mark = () => panel.page.document.querySelector(".mark");
	expect(panel.ignoresMouse).toBe(false);
	// Under the floating panels, which have the button to end it.
	expect(panel.calls.at(-1)).toEqual(["top", true, "floating", -1]);
	expect(mark()?.getAttribute("style")).toContain("left:100px;top:50px");
	const drawn = pad();
	expect(drawn).not.toBeNull();

	// A repaint keeps the strokes, and the model can't erase the marker.
	overlay.draw(display, [{ kind: "clear" }], picture);
	await settle();
	expect(pad()).toBe(drawn);
	expect(panel.find("c")).toBeNull();
	expect(mark()).not.toBeNull();
	expect(overlay.marked()).toEqual([dot]);

	const old = overlay.stamp("task");
	const circle = { kind: "circle", id: "c", x: 10, y: 10, radius: 4 };
	overlay.draw(display, [circle], picture, display.bounds, old);
	await settle();
	expect(panel.find("c")).not.toBeNull();
	overlay.replace();
	overlay.draw(display, [circle], picture, display.bounds, old);
	await settle();
	expect(panel.find("c")).toBeNull();
	expect(pad()).toBe(drawn);
	expect(mark()).not.toBeNull();

	overlay.ink(undefined);
	expect(panel.ignoresMouse).toBe(true);
	expect(panel.calls.at(-1)).toEqual(["top", true, "screen-saver"]);
	await settle();
	expect(pad()).toBeNull();
	overlay.unmark();
	expect(panel.destroyed).toBe(true);

	// Ink alone leaves no panel behind.
	overlay.ink(display);
	overlay.ink(undefined);
	expect(windows.at(-1)!.destroyed).toBe(true);
	overlay.close();
});

test("a late ink panel load failure leaves the replacement alone", async () => {
	windows.length = 0;
	const firstLoad = Promise.withResolvers<void>();
	const secondLoad = Promise.withResolvers<void>();
	const pendingLoads = [firstLoad, secondLoad];
	class HeldLoad extends Fake {
		override loadURL = () => pendingLoads.shift()?.promise ?? Promise.resolve();
	}
	const overlay = macOverlay(HeldLoad as never, true, fakeScreens());
	try {
		overlay.ink(display);
		const first = windows[0]!;
		overlay.ink(undefined);
		expect(first.destroyed).toBe(true);
		overlay.ink(display);
		expect(windows).toHaveLength(2);
		const second = windows[1]!;

		firstLoad.reject(new Error("first panel failed to load"));
		await settle();
		expect(second.destroyed).toBe(false);
		expect(second.ignoresMouse).toBe(false);

		secondLoad.reject(new Error("second panel failed to load"));
		await settle();
		expect(second.destroyed).toBe(true);

		overlay.ink(display);
		await settle();
		expect(windows).toHaveLength(3);
		const fresh = windows[2]!;
		expect(fresh.visible).toBe(true);
		expect(fresh.page.document.getElementById("ink")).not.toBeNull();
	} finally {
		overlay.close();
	}
});
