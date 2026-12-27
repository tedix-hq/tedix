import type { BrowserAction } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { operatePage } from "./browser-page";

// Targets of an earlier turn, or of an earlier share of the same page, are stale.
let epochs = 0;

/**
 * A tedi's use of one page. It is locked to one site and waits while the person
 * has control, and the person's input reaches the page only while they do.
 */
export function controlPage(
	page: Electron.WebContents,
	origin: string,
	host: {
		/** Control changed hands. */
		onTransfer: () => void;
		/** The tedi is done; says what that did. */
		onClose: () => string;
		/** The person clicked or typed while the tedi had control. */
		onInput?: () => void;
	},
) {
	let human = false;
	let busy = false;
	let ended = false;
	let epoch = ++epochs;
	const onSite = () => URL.parse(page.getURL())?.origin === origin;
	function onKey(event: Electron.Event, input: Electron.Input) {
		if (human) return;
		event.preventDefault();
		// Command-Tab and the like leave the page alone.
		if (
			input.type === "keyDown" &&
			!["Meta", "Control", "Alt", "Shift"].includes(input.key)
		)
			host.onInput?.();
	}
	function onMouse(event: Electron.Event, mouse: Electron.MouseInputEvent) {
		if (human) return;
		event.preventDefault();
		if (mouse.type === "mouseDown") host.onInput?.();
	}
	page.on("before-input-event", onKey);
	page.on("before-mouse-event", onMouse);
	function transfer() {
		// Taking control never waits for the tedi's step in progress.
		if (human && !onSite()) return;
		human = !human;
		epoch = ++epochs;
		host.onTransfer();
	}
	return {
		get human() {
			return human;
		},
		onSite,
		allows: (url: URL) => human || url.origin === origin,
		transfer,
		/** Ends the tedi's use for good, also of an answer still on its way. */
		end() {
			ended = true;
			if (page.isDestroyed()) return;
			page.off("before-input-event", onKey);
			page.off("before-mouse-event", onMouse);
		},
		async run(action: BrowserAction) {
			if (human) return "Paused for human control. Wait for handback.";
			if (busy) return "Browser busy";
			if (action.action === "close") return host.onClose();
			if (action.action === "handoff") {
				transfer();
				return "Waiting for human control to finish";
			}
			if (!onSite()) return "Outside approved site";
			busy = true;
			const started = epoch;
			try {
				const code = `(${operatePage.toString()})(${JSON.stringify(action)},${JSON.stringify(origin)},${epoch})`;
				const result = (await page.executeJavaScriptInIsolatedWorld(101, [
					{ code },
				])) as string;
				if (ended) return "The person ended your access to this tab.";
				return started === epoch
					? result
					: "Paused for human control. Wait for handback.";
			} finally {
				busy = false;
			}
		},
	};
}
