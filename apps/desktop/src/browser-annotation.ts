import { setTimeout as delay } from "node:timers/promises";
import { lookForAsk } from "@tedix/api-contract/utils/browser-ask";
import { maskedPicture } from "./browser-native";
import { SETTLE_MS } from "./browser-recording";
import { holdDebugger, releaseDebugger } from "./page-debugger";
import { pageCaughtUp, scrollInputs } from "./page-drawn";

/** Only this redacted copy reaches the editor. The original stays in main. */
export async function captureAnnotation(page: Electron.WebContents) {
	const user = {};
	const send = (method: string, params?: Record<string, unknown>) =>
		page.debugger.sendCommand(method, params);
	async function look() {
		const { cssVisualViewport } = await send("Page.getLayoutMetrics");
		const { scale, offsetX, offsetY } = cssVisualViewport;
		// Redaction coordinates are relative to the layout viewport.
		if (scale !== 1 || offsetX || offsetY) return;
		return lookForAsk(send);
	}
	try {
		holdDebugger(page, user);
		const inputs = scrollInputs(page);
		const before = await look();
		if (!before?.width || !before.height) return;
		// A picture can still show the page as it was just before the look.
		await delay(SETTLE_MS);
		const picture = await page.capturePage(undefined, { stayHidden: true });
		if (!(await pageCaughtUp(page))) return;
		const after = await look();
		if (JSON.stringify(before) !== JSON.stringify(after)) return;
		if (inputs !== scrollInputs(page)) return;
		const { width, height } = picture.getSize();
		const scale = width / before.width;
		if (Math.abs(height - before.height * scale) > Math.max(2, 2 * scale))
			return;
		return maskedPicture(picture, before.hidden, before.width);
	} finally {
		releaseDebugger(page, user);
	}
}

/** Runs only in the Desktop chrome, which is isolated from the guest. */
export async function drawAnnotation(source: string) {
	const paper = document.querySelector<HTMLElement>("#annotation-paper")!;
	const undo = document.querySelector<HTMLButtonElement>("#annotation-undo")!;
	const canvas = document.createElement("canvas");
	canvas.setAttribute("aria-label", "Screenshot drawing area");
	paper.replaceChildren(canvas);
	const image = new Image();
	image.src = source;
	await image.decode();
	if (!canvas.isConnected) return false;
	canvas.width = image.naturalWidth;
	canvas.height = image.naturalHeight;
	const context = canvas.getContext("2d")!;
	const strokes: Path2D[] = [];
	let drawing: { pointer: number; path: Path2D } | undefined;
	const redraw = () => {
		context.drawImage(image, 0, 0);
		for (const stroke of strokes) context.stroke(stroke);
		undo.disabled = strokes.length === 0;
	};
	undo.onclick = () => {
		strokes.pop();
		redraw();
	};
	context.strokeStyle = "#ef4444";
	context.lineWidth = Math.max(3, canvas.width / 180);
	context.lineCap = context.lineJoin = "round";
	const point = (event: PointerEvent) => {
		const box = canvas.getBoundingClientRect();
		return [
			((event.clientX - box.left) * canvas.width) / box.width,
			((event.clientY - box.top) * canvas.height) / box.height,
		] as const;
	};
	canvas.onpointerdown = (event) => {
		if (event.button !== 0 || drawing) return;
		const path = new Path2D();
		const [x, y] = point(event);
		path.moveTo(x, y);
		path.lineTo(x + 0.01, y);
		drawing = { pointer: event.pointerId, path };
		canvas.setPointerCapture(event.pointerId);
		strokes.push(path);
		redraw();
	};
	canvas.onpointermove = (event) => {
		if (drawing?.pointer !== event.pointerId) return;
		drawing.path.lineTo(...point(event));
		redraw();
	};
	canvas.onlostpointercapture = () => {
		drawing = undefined;
	};
	redraw();
	return true;
}
