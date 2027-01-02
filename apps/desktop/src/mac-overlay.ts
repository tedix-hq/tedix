import {
	screenDrawingSchema,
	type ScreenDrawing,
} from "@tedix/api-contract/utils/mac-control";
import type { BrowserWindow, Rectangle } from "electron";

/**
 * Everything Control Mac draws, on one click-through panel for each display:
 * what the model draws, the marker or callout of the next step, and the
 * person's own ink. It only shows: nothing here can send input, so no command
 * needs approval. A panel takes the mouse only while the person's ink is on;
 * besides that, only the small control that erases the drawing under the
 * pointer does.
 *
 * A reply is drawn only while the picture it was planned from is still the
 * latest one: not after a newer picture, another task, input by the person, an
 * erase of everything or a change of the displays. A drawing is painted whole,
 * so a cancel never leaves part of a stroke: what was painted goes with the
 * rest, and what had not arrived yet is not drawn.
 */

type Shape = Exclude<ScreenDrawing, { kind: "remove" } | { kind: "clear" }>;
type Point = { x: number; y: number };
/** A stroke that is still being played back along its path. */
type Playing = { duration: number; started?: number; shown: number };
type Placed = Shape & { play?: Playing; source?: string };
type Display = { id: number; bounds: Rectangle };
type Screens = {
	getCursorScreenPoint(): { x: number; y: number };
	on(event: string, listener: (...args: any[]) => void): unknown;
	off(event: string, listener: (...args: any[]) => void): unknown;
};
/** Taken when a picture is planned, and asked for again when its reply draws. */
export type DrawingStamp = { epoch: number; shot: number };

/** More shapes on one display push out the oldest. */
const MOST_SHAPES = 64;
const COLOUR = "#7951d6";
const PLATTER = "#1b1230";
const STROKE = 3;
const LINE = 40;
/** A stroke is played back at this many points a second, within these times. */
const PACE = 800;
const SHORTEST_MS = 250;
const LONGEST_MS = 1200;
const FRAME_MS = 16;
/** How far from a corner a stroke starts to turn, and in how many pieces. */
const TURN = 12;
const PIECES = 5;
/** The erase control, and how often the pointer is looked up while it may show. */
const CONTROL = 22;
const HOVER_MS = 80;
const NEAR = 6;

const PAGE =
	"data:text/html;charset=utf-8," +
	encodeURIComponent(
		`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'">` +
			`<style>*{pointer-events:none;user-select:none}html,body{margin:0;overflow:hidden;background:transparent}.drawings{display:block;width:100vw;height:100vh;filter:drop-shadow(0 0 1px #000a);font:14px/18px system-ui}` +
			`.ring{display:block;filter:drop-shadow(0 1px 1px #20133788)}@media(prefers-reduced-motion:no-preference){.ring circle{transform-origin:18px 18px;animation:land 240ms ease-out}@keyframes land{from{transform:scale(.6);opacity:.3}}}</style><body></body>`,
	);
/** Where an action goes, in a 36 by 36 box around that point. */
export function ring(colour: string) {
	return `<svg class="ring" width="36" height="36" viewBox="0 0 36 36" fill="none"><circle cx="18" cy="18" r="11" stroke="white" stroke-width="5"/><circle cx="18" cy="18" r="11" stroke="${colour}" stroke-width="2.5"/><path d="M18 18 33 24 27 26 24 33Z" fill="${colour}" stroke="white" stroke-linejoin="round" stroke-width="2"/></svg>`;
}

/**
 * Puts the drawings and markers in the page, and adds or takes away the
 * surface for the person's ink. Redrawing keeps the strokes on it.
 */
function script(drawings: string, marks: string, ink: Rectangle | undefined) {
	return `{
const layer = (id) => document.getElementById(id) ?? document.body.appendChild(Object.assign(document.createElement("div"), { id }));
layer("art").innerHTML = ${JSON.stringify(drawings)};
const marks = layer("marks");
// A stroke being played redraws every frame. Putting an unchanged marker in
// again would start its landing over each time.
if (marks.was !== ${JSON.stringify(marks)}) marks.innerHTML = marks.was = ${JSON.stringify(marks)};
let pad = document.getElementById("ink");
if (${!ink}) pad?.remove();
else if (!pad) {
	pad = document.body.appendChild(Object.assign(document.createElement("canvas"), { id: "ink", width: ${ink?.width}, height: ${ink?.height} }));
	// A fully transparent surface would let the pointer through.
	pad.style.cssText = "position:fixed;left:0;top:0;pointer-events:auto;cursor:crosshair;background:rgba(0,0,0,.01)";
	const stroke = () => Object.assign(pad.getContext("2d"), { strokeStyle: "#087fff", lineWidth: 4, lineCap: "round" });
	pad.onpointerdown = (e) => { pad.setPointerCapture(e.pointerId); const c = stroke(); c.beginPath(); c.moveTo(e.clientX, e.clientY); };
	pad.onpointermove = (e) => { if (pad.hasPointerCapture(e.pointerId)) { const c = stroke(); c.lineTo(e.clientX, e.clientY); c.stroke(); } };
}
}; undefined`;
}

const ERASE =
	"data:text/html;charset=utf-8," +
	encodeURIComponent(
		`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'">` +
			`<style>*{user-select:none}html,body{margin:0;overflow:hidden;background:transparent}button{display:block;width:100vw;height:100vh;padding:0;border:1px solid #fff;border-radius:50%;background:${PLATTER};color:#fff;font:16px/1 system-ui;cursor:pointer}</style>` +
			`<button aria-label="Erase this drawing" title="Erase this drawing">×</button>`,
	);

const text = (value: string) =>
	value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const n = (value: number) => Math.round(value * 10) / 10;

const between = (a: Point, b: Point, part: number) => ({
	x: a.x + (b.x - a.x) * part,
	y: a.y + (b.y - a.y) * part,
});
const distance = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);
const measure = (path: Point[]) =>
	path.slice(1).reduce((sum, p, index) => sum + distance(path[index]!, p), 0);

/**
 * Rounds the corners only: both ends stay, and so does every straight part
 * further than `TURN` from a corner, so that a pointed shape keeps its look.
 */
function smooth(points: Point[]) {
	const path = [points[0]!];
	for (let index = 1; index < points.length - 1; index++) {
		const [before, corner, after] = points.slice(index - 1, index + 2) as [
			Point,
			Point,
			Point,
		];
		const cut = (to: Point) =>
			between(corner, to, Math.min(0.5, TURN / (distance(corner, to) || 1)));
		const from = cut(before);
		const to = cut(after);
		for (let piece = 0; piece <= PIECES; piece++) {
			const part = piece / PIECES;
			path.push(
				between(between(from, corner, part), between(corner, to, part), part),
			);
		}
	}
	path.push(points.at(-1)!);
	return path;
}

/** The first `part` of the path's length. */
function upTo(path: Point[], part: number) {
	if (part >= 1) return path;
	let left = measure(path) * part;
	const found = [path[0]!];
	for (const next of path.slice(1)) {
		const last = found.at(-1)!;
		const long = distance(last, next);
		if (long >= left) {
			if (left > 0) found.push(between(last, next, left / long));
			break;
		}
		found.push(next);
		left -= long;
	}
	return found;
}

function lines(value: string) {
	const found: string[] = [];
	for (const paragraph of value.split("\n")) {
		let line = "";
		for (let word of paragraph.split(/\s+/).filter(Boolean)) {
			if (line && line.length + 1 + word.length > LINE) {
				found.push(line);
				line = "";
			}
			while (word.length > LINE) {
				found.push(word.slice(0, LINE));
				word = word.slice(LINE);
			}
			line = line ? `${line} ${word}` : word;
		}
		if (line) found.push(line);
	}
	return found;
}

/** Where a label goes: kept on the display, so that it can be read near an edge. */
function labelBox(shape: Extract<Shape, { kind: "label" }>, size: Rectangle) {
	const rows = lines(shape.text);
	const width = Math.max(0, ...rows.map((row) => row.length)) * 8;
	const height = rows.length * 18;
	return {
		rows,
		width,
		height,
		x: Math.max(4, Math.min(shape.x, size.width - width - 4)),
		y: Math.max(4, Math.min(shape.y, size.height - height - 4)),
	};
}

/** What a shape covers, in the panel's own points. */
function covers(shape: Shape, size: Rectangle): Rectangle {
	if (shape.kind === "label") return labelBox(shape, size);
	if (shape.kind === "circle" || shape.kind === "arc") {
		const { x, y, radius: r } = shape;
		return { x: x - r, y: y - r, width: 2 * r, height: 2 * r };
	}
	const points =
		shape.kind === "polyline"
			? shape.points
			: [
					{ x: shape.x, y: shape.y },
					{ x: shape.x2, y: shape.y2 },
				];
	const x = Math.min(...points.map((p) => p.x));
	const y = Math.min(...points.map((p) => p.y));
	return {
		x,
		y,
		width: Math.max(...points.map((p) => p.x)) - x,
		height: Math.max(...points.map((p) => p.y)) - y,
	};
}

const within = (
	point: { x: number; y: number },
	{ x, y, width, height }: Rectangle,
	near = 0,
) =>
	point.x >= x - near &&
	point.x <= x + width + near &&
	point.y >= y - near &&
	point.y <= y + height + near;

/** One shape, already in the panel's own points. */
function element(shape: Shape, size: Rectangle) {
	const colour = text(shape.colour ?? COLOUR);
	const stroke = `fill="none" stroke="${colour}" stroke-width="${shape.width ?? STROKE}" stroke-linecap="round" stroke-linejoin="round"`;
	const id = `data-id="${text(shape.id)}"`;
	switch (shape.kind) {
		case "box":
		case "rect":
		case "fill":
		case "platter": {
			const x = Math.min(shape.x, shape.x2);
			const y = Math.min(shape.y, shape.y2);
			const place = `x="${n(x)}" y="${n(y)}" width="${n(Math.abs(shape.x2 - shape.x))}" height="${n(Math.abs(shape.y2 - shape.y))}"`;
			if (shape.kind === "rect") return `<rect ${id} ${place} ${stroke}/>`;
			if (shape.kind === "box")
				return `<rect ${id} ${place} rx="10" ${stroke}/>`;
			// A colour with its own transparency keeps it.
			const solid = (shape.colour?.length ?? 0) < 9;
			return shape.kind === "fill"
				? `<rect ${id} ${place} fill="${colour}"${solid ? ' fill-opacity="0.25"' : ""}/>`
				: `<rect ${id} ${place} rx="10" fill="${text(shape.colour ?? PLATTER)}"${solid ? ' fill-opacity="0.88"' : ""}/>`;
		}
		case "line":
			return `<line ${id} x1="${n(shape.x)}" y1="${n(shape.y)}" x2="${n(shape.x2)}" y2="${n(shape.y2)}" ${stroke}/>`;
		case "circle":
			return `<circle ${id} cx="${n(shape.x)}" cy="${n(shape.y)}" r="${n(shape.radius)}" ${stroke}/>`;
		case "arc": {
			const { x, y, radius: r, startAngle, endAngle } = shape;
			// Clockwise from the right; equal ends are the whole circle.
			const sweep = (((endAngle - startAngle) % 360) + 360) % 360;
			if (!sweep)
				return `<circle ${id} cx="${n(x)}" cy="${n(y)}" r="${n(r)}" ${stroke}/>`;
			const at = (degrees: number) => {
				const angle = (degrees * Math.PI) / 180;
				return `${n(x + r * Math.cos(angle))} ${n(y + r * Math.sin(angle))}`;
			};
			return `<path ${id} d="M ${at(startAngle)} A ${n(r)} ${n(r)} 0 ${sweep > 180 ? 1 : 0} 1 ${at(startAngle + sweep)}" ${stroke}/>`;
		}
		case "polyline":
			return `<polyline ${id} points="${shape.points.map((p) => `${n(p.x)},${n(p.y)}`).join(" ")}" ${stroke}/>`;
		case "label": {
			const { rows, x, y } = labelBox(shape, size);
			const look =
				shape.textStyle === "bold"
					? ' font-weight="700"'
					: shape.textStyle === "monospace"
						? ' font-family="ui-monospace, monospace"'
						: "";
			return `<text ${id} fill="${text(shape.colour ?? "#ffffff")}" stroke="${PLATTER}" stroke-width="3" stroke-linejoin="round" paint-order="stroke" dominant-baseline="text-before-edge"${look}>${rows
				.map(
					(row, index) =>
						`<tspan x="${n(x)}" y="${n(y + index * 18)}" dir="auto">${text(row)}</tspan>`,
				)
				.join("")}</text>`;
		}
	}
}

export function macOverlay(
	Window: typeof BrowserWindow,
	protect: boolean,
	screens: Screens,
	{
		still = () => false,
		busy = () => false,
		changed: told = () => {},
	}: {
		/** For Reduce Motion: a stroke shows complete at once. */
		still?: () => boolean;
		/** Input is being sent: no control may be where it could be clicked. */
		busy?: () => boolean;
		/** How many drawings are shown. */
		changed?: (count: number) => void;
	} = {},
) {
	const panels = new Map<
		number,
		{
			window: BrowserWindow;
			loaded: Promise<unknown>;
			size: Rectangle;
			shapes: Map<string, Placed>;
			/** In screen coordinates. */
			marks: Map<string, { bounds: Rectangle; html: string }>;
			origin: Rectangle;
			inking: boolean;
		}
	>();
	let closed = false;
	let frames: ReturnType<typeof setInterval> | undefined;

	const playing = (shapes: Map<string, Placed>) =>
		[...shapes.values()].some((shape) => shape.play);
	function halt() {
		clearInterval(frames);
		frames = undefined;
	}
	/** Frames only while a stroke is being played. */
	function tick() {
		let more = false;
		for (const [display, panel] of panels)
			if (playing(panel.shapes)) {
				more = true;
				paint(display);
			}
		if (!more) halt();
	}
	/** The shape as this frame shows it. */
	function frame(shape: Placed): Shape {
		const { play } = shape;
		if (!play || shape.kind !== "polyline") return shape;
		const now = performance.now();
		play.started ??= now;
		const time = still() ? 1 : (now - play.started) / play.duration;
		if (time >= 1) {
			delete shape.play;
			return shape;
		}
		// Gathers speed and slows down again.
		play.shown = time * time * (3 - 2 * time);
		return { ...shape, points: upTo(shape.points, play.shown) };
	}
	let epoch = 0;
	let shot = 0;
	let task: unknown;
	/** The reply to the latest picture drew something. */
	let drew = false;
	/** Erased by the person and not yet told to the planner. */
	let erasures: string[] = [];
	/** Erased since the latest picture: its reply may not bring them back. */
	const gone = new Set<string>();
	let shown = 0;
	let watching: ReturnType<typeof setInterval> | undefined;
	let control: BrowserWindow | undefined;
	/** The drawing the control would erase, while it is shown. */
	let aimed: { display: number; id: string; at: Rectangle } | undefined;

	/** After any change to what is shown. */
	function counted() {
		let count = 0;
		for (const panel of panels.values()) count += panel.shapes.size;
		if (aimed && !panels.get(aimed.display)?.shapes.has(aimed.id)) unaim();
		if (count && !watching && !closed) watching = setInterval(hover, HOVER_MS);
		if (!count && watching) {
			clearInterval(watching);
			watching = undefined;
		}
		if (count !== shown) told((shown = count));
	}
	function drop(display: number) {
		const panel = panels.get(display);
		panels.delete(display);
		if (panel && !panel.window.isDestroyed()) panel.window.destroy();
		counted();
	}
	/** Shows a changed panel, or takes away one with nothing left on it. */
	function update(display: number) {
		const panel = panels.get(display);
		if (!panel) return;
		if (!panel.shapes.size && !panel.marks.size && !panel.inking)
			return drop(display);
		paint(display);
		counted();
	}
	/**
	 * For an interruption: strokes stay as far as they have been shown, and no
	 * further frame follows.
	 */
	function stop() {
		halt();
		for (const { shapes } of panels.values())
			for (const [id, shape] of shapes) {
				const { play } = shape;
				if (!play || shape.kind !== "polyline") continue;
				delete shape.play;
				if (play.started === undefined) shapes.delete(id);
				else shape.points = upTo(shape.points, play.shown);
			}
		counted();
	}
	/** Takes the drawings off the screen. A reply still on its way may draw. */
	function wipe() {
		halt();
		erasures = [];
		for (const [display, panel] of panels) {
			if (!panel.shapes.size) continue;
			panel.shapes.clear();
			update(display);
		}
		counted();
	}
	function clear() {
		epoch++;
		wipe();
	}
	function unaim() {
		aimed = undefined;
		if (control && !control.isDestroyed()) control.hide();
	}
	/** One click-through or control window, above menus and on every space. */
	function float(bounds: Rectangle, extra: object = {}) {
		const window = new Window({
			type: "panel",
			...bounds,
			transparent: true,
			frame: false,
			focusable: false,
			show: false,
			skipTaskbar: true,
			hasShadow: false,
			resizable: false,
			movable: false,
			// Lets macOS place it over the menu bar.
			enableLargerThanScreen: true,
			webPreferences: {
				sandbox: true,
				contextIsolation: true,
				nodeIntegration: false,
			},
			...extra,
		});
		window.setContentProtection(protect);
		// Above menus.
		window.setAlwaysOnTop(true, "screen-saver");
		window.setVisibleOnAllWorkspaces(true, {
			visibleOnFullScreen: true,
			skipTransformProcessType: true,
		});
		return window;
	}
	function makeControl() {
		const window = float(
			{ x: 0, y: 0, width: CONTROL, height: CONTROL },
			// The first click counts, without bringing Tedix forward.
			{ acceptFirstMouse: true },
		);
		const pressed = () => {
			if (window.isDestroyed()) return;
			void window.webContents
				.executeJavaScript(
					`new Promise((done) => addEventListener("click", () => done(1), { once: true }))`,
				)
				.then(() => {
					if (window.isDestroyed()) return;
					if (aimed) erase(aimed.display, aimed.id);
					pressed();
				})
				.catch(() => {});
		};
		void window
			.loadURL(ERASE)
			.then(pressed)
			.catch(() => {
				if (control === window) control = undefined;
				if (!window.isDestroyed()) window.destroy();
			});
		return window;
	}
	/** Shows the control on the smallest drawing under the pointer. */
	function hover() {
		const at = screens.getCursorScreenPoint();
		if (busy()) return unaim();
		// Kept while the pointer is on it, also past the drawing's edge.
		if (aimed && within(at, aimed.at)) return;
		let best: (NonNullable<typeof aimed> & { area: number }) | undefined;
		for (const [display, panel] of panels) {
			const { size } = panel;
			const local = { x: at.x - size.x, y: at.y - size.y };
			for (const shape of panel.shapes.values()) {
				const box = covers(shape, size);
				const area = box.width * box.height;
				if (!within(local, box, NEAR) || (best && area > best.area)) continue;
				// On the top right corner, and wholly on the display.
				const place = (value: number, most: number) =>
					Math.round(Math.max(0, Math.min(value - CONTROL / 2, most)));
				best = {
					display,
					id: shape.id,
					area,
					at: {
						x: size.x + place(box.x + box.width, size.width - CONTROL),
						y: size.y + place(box.y, size.height - CONTROL),
						width: CONTROL,
						height: CONTROL,
					},
				};
			}
		}
		if (!best) return unaim();
		aimed = best;
		control ??= makeControl();
		control.setBounds(best.at);
		control.showInactive();
	}
	function erase(display: number, id: string) {
		const panel = panels.get(display);
		const shape = panel?.shapes.get(id);
		if (!panel || !shape) return;
		panel.shapes.delete(id);
		gone.add(`${display}:${id}`);
		const name =
			shape.kind === "label"
				? `label “${shape.text.replace(/\s+/g, " ")}”`
				: `${shape.kind} with id “${shape.id}”`;
		erasures.push(
			`The person erased your drawing, the ${name}. It is no longer on the screen.`,
		);
		update(display);
	}
	/** A changed work area, such as a Dock that hides, moves nothing drawn. */
	const displays = (_event: unknown, _display: unknown, what?: string[]) => {
		if (!what?.every((one) => one === "workArea")) clear();
	};
	const displayEvents = [
		"display-added",
		"display-removed",
		"display-metrics-changed",
	];
	for (const event of displayEvents) screens.on(event, displays);
	function open({ id, bounds }: Display) {
		// So that the first stroke of the person's ink is not lost.
		const window = float(bounds, { acceptFirstMouse: true });
		window.setIgnoreMouseEvents(true);
		const loaded = window.loadURL(PAGE).then(() => {
			if (window.isDestroyed()) return;
			window.showInactive();
			window.setBounds(bounds);
		});
		const panel = {
			window,
			loaded,
			size: bounds,
			shapes: new Map<string, Placed>(),
			marks: new Map<string, { bounds: Rectangle; html: string }>(),
			origin: bounds,
			inking: false,
		};
		panels.set(id, panel);
		// A panel that can't load is made again by the next drawing.
		void loaded.catch(() => {
			if (panels.get(id) === panel) drop(id);
		});
		return panel;
	}
	function paint(display: number) {
		const panel = panels.get(display);
		if (!panel) return;
		void panel.loaded
			.then(() => {
				if (panel.window.isDestroyed()) return;
				const { width, height } = panel.size;
				const drawings = panel.shapes.size
					? `<svg class="drawings" viewBox="0 0 ${width} ${height}">${[...panel.shapes.values()].map((shape) => element(frame(shape), panel.size)).join("")}</svg>`
					: "";
				const marks = [...panel.marks.values()]
					.map(
						({ bounds, html }) =>
							`<div class="mark" style="position:fixed;left:${n(bounds.x - panel.origin.x)}px;top:${n(bounds.y - panel.origin.y)}px;width:${n(bounds.width)}px;height:${n(bounds.height)}px">${html}</div>`,
					)
					.join("");
				return panel.window.webContents.executeJavaScript(
					script(drawings, marks, panel.inking ? panel.size : undefined),
				);
			})
			.catch(() => {});
	}

	return {
		/** Strokes stay as far as they have been shown. */
		stop,
		/**
		 * Commands are in the coordinates of `picture`, which shows `shown` of the
		 * screen. Local plans count in thousandths: give 1000 by 1000. What does
		 * not match the schema is left out.
		 */
		draw(
			display: Display,
			commands: readonly unknown[],
			picture: { width: number; height: number },
			shown: Rectangle = display.bounds,
			/** Of the picture the commands were planned from. */
			since?: DrawingStamp,
		) {
			if (closed) return;
			if (since && (since.epoch !== epoch || since.shot !== shot)) return;
			const schema = screenDrawingSchema(picture);
			const sx = shown.width / picture.width;
			const sy = shown.height / picture.height;
			const x = (value: number) => shown.x - display.bounds.x + value * sx;
			const y = (value: number) => shown.y - display.bounds.y + value * sy;
			let changed = false;
			for (const raw of commands) {
				const parsed = schema.safeParse(raw);
				if (!parsed.success) continue;
				const command = parsed.data;
				if (command.kind === "clear") {
					wipe();
					continue;
				}
				let panel = panels.get(display.id);
				if (command.kind === "remove") {
					changed = !!panel?.shapes.delete(command.id) || changed;
					continue;
				}
				if (gone.has(`${display.id}:${command.id}`)) continue;
				drew = true;
				panel ??= open(display);
				let shape: Placed =
					command.kind === "polyline"
						? {
								...command,
								points: smooth(
									command.points.map((p) => ({ x: x(p.x), y: y(p.y) })),
								),
							}
						: "x2" in command
							? {
									...command,
									x: x(command.x),
									y: y(command.y),
									x2: x(command.x2),
									y2: y(command.y2),
								}
							: "radius" in command
								? {
										...command,
										x: x(command.x),
										y: y(command.y),
										radius: command.radius * sx,
									}
								: { ...command, x: x(command.x), y: y(command.y) };
				if (shape.kind === "polyline") {
					const source = JSON.stringify(shape.points);
					const before = panel.shapes.get(shape.id);
					// The same stroke sent again is not played a second time.
					const play =
						before?.source === source
							? before.play
							: {
									duration: Math.max(
										SHORTEST_MS,
										Math.min(LONGEST_MS, (measure(shape.points) / PACE) * 1000),
									),
									shown: 0,
								};
					shape = { ...shape, source, play };
				}
				// The same id replaces, and keeps its place in the stack.
				panel.shapes.set(shape.id, shape);
				if (panel.shapes.size > MOST_SHAPES)
					panel.shapes.delete(panel.shapes.keys().next().value!);
				changed = true;
			}
			if (!changed) return;
			update(display.id);
			const shapes = panels.get(display.id)?.shapes;
			if (shapes && playing(shapes)) frames ??= setInterval(tick, FRAME_MS);
		},
		/**
		 * A picture is about to be planned for this task. Another task's
		 * drawings go.
		 */
		stamp(of?: unknown): DrawingStamp {
			if (task !== undefined && of !== task) clear();
			task = of;
			drew = false;
			gone.clear();
			return { epoch, shot: ++shot };
		},
		/** The person's input. What is shown stays; replies on their way don't draw. */
		interrupt() {
			epoch++;
			unaim();
			stop();
		},
		/** The task is over. Drawings in its last reply are the answer, and stay. */
		finish() {
			if (!drew) wipe();
			erasures = [];
		},
		clear,
		/**
		 * The screen has changed since the picture drawn on. What the person
		 * erased is still to be told.
		 */
		replace() {
			const untold = erasures;
			clear();
			erasures = untold;
		},
		/** The person erases everything. */
		eraseAll() {
			if (!shown) return;
			clear();
			erasures = [
				"The person erased all your drawings. None is on the screen.",
			];
		},
		/** Puts what the person erased in the planner's next history. */
		tell(memory: { record(kind: "plan", text: string): void }) {
			for (const note of erasures) memory.record("plan", note);
			erasures = [];
		},
		/** The point is on the erase control, so a click there is for it alone. */
		owns: (point: { x: number; y: number }) =>
			!!aimed && within(point, aimed.at),
		/** Shows or moves a marker. `bounds` are in screen coordinates. */
		mark(display: Display, key: string, bounds: Rectangle, html: string) {
			if (closed) return;
			const panel = panels.get(display.id) ?? open(display);
			panel.marks.set(key, { bounds, html });
			paint(display.id);
		},
		unmark() {
			for (const [id, panel] of panels) {
				if (!panel.marks.size) continue;
				panel.marks.clear();
				update(id);
			}
		},
		/** Where the markers are, in screen coordinates. */
		marked: () =>
			[...panels.values()].flatMap((panel) =>
				[...panel.marks.values()].map((mark) => mark.bounds),
			),
		/**
		 * The person's own ink on one display, or none. While it is on, that
		 * panel takes the mouse, one level under the floating panels, so that
		 * the window with the button to end it stays usable.
		 */
		ink(display: Display | undefined) {
			for (const [id, panel] of panels) {
				if (!panel.inking) continue;
				panel.inking = false;
				panel.window.setIgnoreMouseEvents(true);
				panel.window.setAlwaysOnTop(true, "screen-saver");
				update(id);
			}
			if (!display || closed) return;
			const panel = panels.get(display.id) ?? open(display);
			panel.inking = true;
			panel.window.setIgnoreMouseEvents(false);
			panel.window.setAlwaysOnTop(true, "floating", -1);
			paint(display.id);
		},
		/** Nothing is drawn after this, also by a reply that arrives late. */
		close() {
			closed = true;
			clear();
			for (const display of panels.keys()) drop(display);
			for (const event of displayEvents) screens.off(event, displays);
			if (control && !control.isDestroyed()) control.destroy();
			control = undefined;
		},
	};
}
