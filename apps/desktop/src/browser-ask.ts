import { MACHINE_IMAGE_DATA_PREFIX } from "@tedix/api-contract/schemas/machine-tool-calls";
import {
	ASK_ANSWERS,
	ASK_FAILED,
	askAbout,
	type AskAnswer,
	type AskFile,
	type AskKind,
	elementAt,
	type PageSend,
	pickElement,
} from "@tedix/api-contract/utils/browser-ask";
import { maskedPicture } from "./browser-native";
import { SETTLE_MS } from "./browser-recording";
import { holdDebugger, releaseDebugger } from "./page-debugger";
import { pageCaughtUp, scrollInputs } from "./page-drawn";

/**
 * Takes the page, a selection or a clicked element from a tab the person opened
 * into their message. Only the person's own click in the toolbar starts it.
 */
export function askFromPage(
	page: Electron.WebContents,
	host: {
		pageBounds: () => Electron.Rectangle;
		/** Puts the files into the message the person is writing. */
		addToChat: (files: AskFile[]) => Promise<AskAnswer>;
		showStatus: (message: string) => void;
		/** The person starts or stops choosing an element. */
		onPicking: (picking: boolean) => void;
	},
) {
	const send: PageSend = (method, params) =>
		page.debugger.sendCommand(method, params);
	let busy = false;
	/** The debugger user of the choice under way. */
	let picking: object | null = null;
	let pointer: { x: number; y: number } | null = null;
	let outlining = false;

	/** One at a time, and only for as long as it needs the page. */
	async function take(read: () => Promise<AskFile[] | string>) {
		if (busy) return;
		busy = true;
		const user = {};
		const from = page.getURL();
		let message = ASK_FAILED;
		try {
			holdDebugger(page, user);
			const files = await read();
			if (typeof files === "string") message = files;
			// What was read belongs to the page the person looked at.
			else if (page.getURL() === from)
				message = ASK_ANSWERS[await host.addToChat(files)];
		} catch {
			// The page went away or did not answer.
		} finally {
			busy = false;
			releaseDebugger(page, user);
		}
		if (!page.isDestroyed()) host.showStatus(message);
	}

	const place = ({ x, y }: { x: number; y: number }) => {
		const { width } = host.pageBounds();
		return { x: x / width, y: y / width };
	};
	const clearOutline = () => send("Overlay.hideHighlight").catch(() => {});
	/** Outlines what a click would take. Chromium draws it, not the page. */
	async function outline() {
		if (outlining) return;
		outlining = true;
		try {
			while (picking && pointer) {
				const at = pointer;
				const area = await elementAt(send, place(at));
				if (!picking) break;
				if (area && pointer)
					await send("Overlay.highlightRect", {
						x: Math.round(area.x),
						y: Math.round(area.y),
						width: Math.round(area.width),
						height: Math.round(area.height),
						color: { r: 124, g: 58, b: 237, a: 0.15 },
						outlineColor: { r: 124, g: 58, b: 237, a: 1 },
					});
				if (pointer === at) break;
			}
		} catch {
			// The page is loading; the next move tries again.
		} finally {
			outlining = false;
			if (!pointer || !picking) void clearOutline();
		}
	}
	function stop() {
		if (!picking) return;
		const user = picking;
		picking = pointer = null;
		page.off("before-mouse-event", onMouse);
		page.off("before-input-event", onKey);
		page.off("did-start-navigation", onNavigation);
		if (!page.isDestroyed())
			void clearOutline().finally(() => releaseDebugger(page, user));
		host.onPicking(false);
	}
	function onNavigation(details: { isMainFrame: boolean }) {
		if (details.isMainFrame) stop();
	}
	function onKey(event: Electron.Event, input: Electron.Input) {
		if (input.key !== "Escape") return;
		event.preventDefault();
		if (input.type === "keyDown") stop();
	}
	/** The page gets no click while the person chooses; it still scrolls. */
	function onMouse(event: Electron.Event, mouse: Electron.MouseInputEvent) {
		if (mouse.type === "mouseWheel") {
			pointer = null;
			void clearOutline();
			return;
		}
		event.preventDefault();
		if (busy) return;
		if (mouse.type === "mouseLeave") {
			pointer = null;
			void clearOutline();
		} else if (mouse.type === "mouseMove") {
			pointer = { x: mouse.x, y: mouse.y };
			void outline();
		} else if (mouse.type === "mouseUp" && mouse.button === "left") {
			const at = place(mouse);
			pointer = null;
			// The page keeps its size, and gets no click, until it is read.
			void take(async () => {
				await clearOutline();
				return pickElement(send, at, async (look, area) => {
					// Until the outline is off the screen, and the picture cannot show
					// the page as it was before the look.
					await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
					const inputs = scrollInputs(page);
					const picture = await page.capturePage(undefined, {
						stayHidden: true,
					});
					if (!(await pageCaughtUp(page)) || inputs !== scrollInputs(page))
						return;
					return maskedPicture(picture, look.hidden, look.width, area)?.slice(
						MACHINE_IMAGE_DATA_PREFIX.length,
					);
				});
			}).finally(stop);
		}
	}
	return {
		about: (kind: AskKind) => take(() => askAbout(send, kind)),
		get picking() {
			return picking !== null;
		},
		async pick() {
			if (picking || busy) return;
			const user = {};
			picking = user;
			page.on("before-mouse-event", onMouse);
			page.on("before-input-event", onKey);
			page.on("did-start-navigation", onNavigation);
			host.onPicking(true);
			page.focus();
			try {
				holdDebugger(page, user);
				await send("DOM.enable");
				await send("Overlay.enable");
			} catch {
				if (picking !== user) return;
				stop();
				host.showStatus(ASK_FAILED);
			}
		},
		stop,
	};
}
