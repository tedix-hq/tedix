import { nativeImage } from "electron";
import {
	MACHINE_IMAGE_DATA_PREFIX,
	machineImageData,
} from "@tedix/api-contract/schemas/machine-tool-calls";
import type { PageArea, PagePoint } from "./browser-page";
import { holdDebugger, releaseDebugger } from "./page-debugger";

type Send = (
	method: string,
	params?: Record<string, unknown>,
) => ReturnType<Electron.Debugger["sendCommand"]>;
type FileChooser = { backendNodeId?: number; frameId: string; mode: string };
export type NativePage = {
	send: Send;
	/** The file picker the page asked for; Chromium shows none meanwhile. */
	chooser: () => FileChooser | undefined;
	/** What the page started to drag, if it uses the browser's own dragging. */
	dragged: () => { items: unknown[]; dragOperationsMask: number } | undefined;
};

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Real input needs the page's debugger connection. It is open only for one
 * step at a time and never evaluates anything a tedi wrote.
 */
export function nativeAccess(page: Electron.WebContents) {
	let last: Promise<unknown> = Promise.resolve();
	async function once<T>(work: (native: NativePage) => Promise<T>) {
		const { debugger: connection } = page;
		let chooser: FileChooser | undefined;
		let dragged: ReturnType<NativePage["dragged"]>;
		function onMessage(_event: unknown, method: string, params: unknown) {
			if (method === "Page.fileChooserOpened") chooser = params as FileChooser;
			if (method === "Input.dragIntercepted") {
				const { data } = params as {
					data: NonNullable<ReturnType<NativePage["dragged"]>>;
				};
				// Never the files a page may name in what it lets you drag.
				dragged = {
					items: data.items,
					dragOperationsMask: data.dragOperationsMask,
				};
			}
		}
		const user = {};
		holdDebugger(page, user);
		connection.on("message", onMessage);
		const send: Send = (method, params) =>
			connection.sendCommand(method, params);
		try {
			await send("Page.enable");
			await send("DOM.enable");
			await send("Page.setInterceptFileChooserDialog", { enabled: true });
			return await work({
				send,
				chooser: () => chooser,
				dragged: () => dragged,
			});
		} finally {
			connection.off("message", onMessage);
			// The connection may stay open for the person's page settings.
			if (!page.isDestroyed() && connection.isAttached())
				await Promise.all([
					send("Page.setInterceptFileChooserDialog", { enabled: false }),
					send("Input.setInterceptDrags", { enabled: false }),
					send("DOM.disable"),
				]).catch(() => {});
			releaseDebugger(page, user);
		}
	}
	return <T>(work: (native: NativePage) => Promise<T>) => {
		const next = last.then(() => once(work));
		last = next.catch(() => {});
		return next;
	};
}

type Node = {
	nodeName: string;
	backendNodeId: number;
	shadowRootType?: string;
	children?: Node[];
	shadowRoots?: Node[];
};
/** Fields in closed shadow roots, which the page's own script world cannot see. */
export async function closedFields({
	send,
}: Pick<NativePage, "send">): Promise<PageArea[]> {
	const { root } = (await send("DOM.getDocument", {
		depth: -1,
		pierce: true,
	})) as { root: Node };
	const found: PageArea[] = [];
	const queue = [{ node: root, closed: false }];
	for (const { node, closed } of queue) {
		if (
			closed &&
			/^(INPUT|TEXTAREA|SELECT|IFRAME|FRAME|OBJECT|EMBED)$/.test(node.nodeName)
		) {
			const { object } = await send("DOM.resolveNode", {
				backendNodeId: node.backendNodeId,
			});
			const { result } = await send("Runtime.callFunctionOn", {
				objectId: object.objectId,
				functionDeclaration:
					"function () { const { x, y, width, height } = this.getBoundingClientRect(); return { x, y, width, height }; }",
				returnByValue: true,
			});
			found.push(result.value);
		}
		// Embedded pages are covered whole, so their documents are not followed.
		for (const child of node.children ?? [])
			queue.push({ node: child, closed });
		for (const shadow of node.shadowRoots ?? [])
			if (shadow.shadowRootType !== "user-agent")
				queue.push({
					node: shadow,
					closed: closed || shadow.shadowRootType === "closed",
				});
	}
	return found;
}

const NAMED: Record<string, [code: number, text?: string]> = {
	Enter: [13, "\r"],
	Tab: [9],
	Escape: [27],
	Space: [32, " "],
	Backspace: [8],
	Delete: [46],
	Home: [36],
	End: [35],
	PageUp: [33],
	PageDown: [34],
	ArrowLeft: [37],
	ArrowUp: [38],
	ArrowRight: [39],
	ArrowDown: [40],
};
const MODIFIERS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
/** macOS edits text through commands, which real input would carry. */
function editingCommand(key: string, modifiers: number) {
	const { Alt, Meta, Shift } = MODIFIERS;
	const held = modifiers & ~Shift;
	const select = modifiers & Shift ? "AndModifySelection" : "";
	const by = (none: string, alt: string, meta: string) =>
		held === 0 ? none : held === Alt ? alt : held === Meta ? meta : undefined;
	const move = (name: string | undefined) => name && `${name}${select}`;
	switch (key.toLowerCase()) {
		case "a":
			return held === Meta ? "selectAll" : undefined;
		case "z":
			return held === Meta ? (select ? "redo" : "undo") : undefined;
		case "backspace":
			return by(
				"deleteBackward",
				"deleteWordBackward",
				"deleteToBeginningOfLine",
			);
		case "delete":
			return by("deleteForward", "deleteWordForward", "deleteToEndOfLine");
		case "arrowleft":
			return move(by("moveLeft", "moveWordLeft", "moveToLeftEndOfLine"));
		case "arrowright":
			return move(by("moveRight", "moveWordRight", "moveToRightEndOfLine"));
		case "arrowup":
			return move(by("moveUp", "moveUp", "moveToBeginningOfDocument"));
		case "arrowdown":
			return move(by("moveDown", "moveDown", "moveToEndOfDocument"));
	}
}

export async function pressKey({ send }: NativePage, chord: string) {
	let key = chord;
	let modifiers = 0;
	for (;;) {
		const held = /^(Alt|Control|Meta|Shift)\+(?=.)/.exec(key)?.[1];
		if (!held) break;
		modifiers |= MODIFIERS[held as keyof typeof MODIFIERS];
		key = key.slice(held.length + 1);
	}
	const named = NAMED[key];
	const letter = [...key].length === 1;
	if (letter && modifiers & MODIFIERS.Shift) key = key.toUpperCase();
	const text = letter ? key : named?.[1];
	const upper = key.toUpperCase();
	const event = {
		key: key === "Space" ? " " : key,
		code: /^[A-Z]$/.test(upper)
			? `Key${upper}`
			: /^\d$/.test(key)
				? `Digit${key}`
				: letter
					? ""
					: key,
		windowsVirtualKeyCode:
			named?.[0] ??
			(/^[A-Z\d]$/.test(upper)
				? upper.charCodeAt(0)
				: letter
					? 0
					: 111 + Number(key.slice(1))),
		modifiers,
	};
	const typed = text && !(modifiers & ~MODIFIERS.Shift) ? text : undefined;
	const command = editingCommand(key, modifiers);
	await send("Input.dispatchKeyEvent", {
		...event,
		type: typed ? "keyDown" : "rawKeyDown",
		...(typed ? { text: typed } : {}),
		...(command ? { commands: [command] } : {}),
	});
	await send("Input.dispatchKeyEvent", { ...event, type: "keyUp" });
}

export type MouseStep = "mouseMoved" | "mousePressed" | "mouseReleased";
/**
 * Drags from one point to another. `end` is asked for once the drag is under
 * way, because the page may have to scroll there first.
 */
export async function drag(
	{ send, dragged }: NativePage,
	mouse: (type: MouseStep, at: PagePoint) => Promise<void>,
	start: PagePoint,
	end: () => Promise<PagePoint | string>,
	/** The person took over or the share ended. */
	stopped: () => boolean,
) {
	await send("Input.setInterceptDrags", { enabled: true });
	await mouse("mouseMoved", start);
	await mouse("mousePressed", start);
	let at = start;
	let entered = false;
	const move = async (to: PagePoint) => {
		at = to;
		const data = dragged();
		if (!data) return mouse("mouseMoved", to);
		await send("Input.dispatchDragEvent", {
			type: entered ? "dragOver" : "dragEnter",
			...to,
			data,
		});
		entered = true;
	};
	let dropped = false;
	try {
		// Pages start a drag only after the pointer moved a little.
		for (const step of [4, 8, 12]) {
			await move({ x: start.x + step, y: start.y + step / 2 });
			await delay(20);
		}
		await delay(60);
		const to = await end();
		if (typeof to === "string") return to;
		const from = at;
		for (let step = 1; step <= 10; step++) {
			if (stopped()) return "Stopped";
			await move({
				x: Math.round(from.x + ((to.x - from.x) * step) / 10),
				y: Math.round(from.y + ((to.y - from.y) * step) / 10),
			});
			await delay(20);
		}
		await move(to);
		if (stopped()) return "Stopped";
		const data = dragged();
		if (data)
			await send("Input.dispatchDragEvent", { type: "drop", ...to, data });
		dropped = true;
		return data
			? "Dropped. Take a snapshot to see the result."
			: "Moved there with the mouse button held. Take a snapshot to see if anything moved.";
	} finally {
		const data = dragged();
		if (!dropped && data)
			await send("Input.dispatchDragEvent", {
				type: "dragCancel",
				...at,
				data,
			}).catch(() => {});
		// Letting go where it started leaves the page as it was.
		await mouse("mouseReleased", dropped ? at : start).catch(() => {});
	}
}

/** Paints over what must not be seen, then fits the picture in one answer. */
export function maskedPicture(
	picture: Electron.NativeImage,
	hidden: PageArea[],
	pageWidth: number,
) {
	const { width, height } = picture.getSize();
	if (picture.isEmpty() || !pageWidth) return;
	const pixels = picture.toBitmap();
	if (pixels.length !== width * height * 4) return;
	const scale = width / pageWidth;
	for (const area of hidden) {
		const left = Math.max(0, Math.floor((area.x - 2) * scale));
		const right = Math.min(width, Math.ceil((area.x + area.width + 2) * scale));
		const top = Math.max(0, Math.floor((area.y - 2) * scale));
		const bottom = Math.min(
			height,
			Math.ceil((area.y + area.height + 2) * scale),
		);
		if (left < right)
			for (let row = top; row < bottom; row++)
				pixels.fill(
					Buffer.from([0, 0, 0, 255]),
					(row * width + left) * 4,
					(row * width + right) * 4,
				);
	}
	const masked = nativeImage.createFromBitmap(pixels, { width, height });
	for (const size of [1024, 896, 768, 640, 512, 384])
		for (const quality of [60, 40]) {
			const result =
				MACHINE_IMAGE_DATA_PREFIX +
				masked
					.resize({ width: Math.min(size, width), quality: "best" })
					.toJPEG(quality)
					.toString("base64");
			if (machineImageData(result)) return result;
		}
}
