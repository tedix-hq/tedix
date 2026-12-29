import { randomUUID } from "node:crypto";
import { WebContentsView } from "electron";
import type { PagePoint } from "./browser-page";

/** Where on the page the tedi acts, and how wide the page is in its own pixels. */
export type CursorPlace = { point: PagePoint; width: number };

const SIZE = 44;
/** The pointer's tip, and the middle of the ring a press shows. */
const TIP = 14;
const GLIDE_STEPS = 10;
const STEP_MS = 16;
/** A new view needs a moment before macOS shows it; a covered one never draws. */
const FIRST_DRAW_MS = 1_000;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const drawing = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
html,body{margin:0;background:transparent;overflow:hidden}
svg,i{position:absolute}
svg{left:${TIP - 3}px;top:${TIP - 3}px;opacity:.4;transition:opacity .25s;filter:drop-shadow(0 1px 2px rgb(0 0 0/.4))}
.on svg{opacity:1}
i{left:0;top:0;width:${2 * TIP}px;height:${2 * TIP}px;border-radius:50%;background:rgb(124 58 237/.45);opacity:0}
</style><i></i>
<svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24"><path d="M3 3l7 18 2.7-7.3L20 11z" fill="#7c3aed" stroke="#fff" stroke-width="2" stroke-linejoin="round"/></svg>`;

/**
 * Shows the person where a tedi acts. It is a small view of its own above the
 * page, so the page can neither see nor fake it, and pictures for the tedi
 * leave it out.
 */
export function agentCursor(
	/** Puts a view over the page, in whichever window holds the tab now. */
	over: {
		add(view: WebContentsView): void;
		remove(view: WebContentsView): void;
	},
	view: WebContentsView,
	/** Whether the tab is on screen at all. */
	tabVisible: () => boolean,
) {
	let overlay: WebContentsView | null = null;
	let ready: Promise<unknown> = Promise.resolve();
	let drawn = false;
	/** Where the tip is in the window that holds the tab; null while no cursor shows. */
	let tip: PagePoint | null = null;
	let glide = 0;
	/** The person pressed on the cursor itself, which lies over the page. */
	let onPress: (() => void) | undefined;

	function open() {
		if (overlay) return overlay;
		const made = new WebContentsView({
			webPreferences: {
				sandbox: true,
				contextIsolation: true,
				nodeIntegration: false,
				devTools: false,
				disableDialogs: true,
				// The cursor must not take the keyboard from the person.
				focusOnNavigation: false,
				partition: randomUUID(),
			},
		});
		overlay = made;
		drawn = false;
		const contents = made.webContents;
		made.setBackgroundColor("#00000000");
		made.setVisible(false);
		contents.setWindowOpenHandler(() => ({ action: "deny" }));
		contents.on("will-navigate", (event) => event.preventDefault());
		contents.on("before-mouse-event", (event, mouse) => {
			event.preventDefault();
			if (mouse.type !== "mouseDown") return;
			hide();
			view.webContents.focus();
			onPress?.();
		});
		over.add(made);
		ready = contents
			.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(drawing)}`)
			.catch(() => {});
		return made;
	}
	function put(at: PagePoint) {
		tip = at;
		overlay?.setBounds({
			x: Math.round(at.x) - TIP,
			y: Math.round(at.y) - TIP,
			width: SIZE,
			height: SIZE,
		});
	}
	/** Bright for a moment, with a ring where the tedi presses. */
	function light(pressed: boolean) {
		void overlay?.webContents
			.executeJavaScript(
				`document.body.className = "on";
				clearTimeout(globalThis.dim);
				globalThis.dim = setTimeout(() => { document.body.className = ""; }, 900);
				if (${pressed}) document.querySelector("i").animate(
					[{ transform: "scale(.3)", opacity: 1 }, { transform: "scale(1)", opacity: 0 }],
					matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 500,
				);`,
			)
			.catch(() => {});
	}
	function hide() {
		glide++;
		tip = null;
		overlay?.setVisible(false);
	}
	const inWindow = ({ point, width }: CursorPlace) => {
		const area = view.getBounds();
		// Page zoom and a page drawn smaller than it is change this ratio.
		const ratio = area.width / (width || area.width);
		return { x: area.x + point.x * ratio, y: area.y + point.y * ratio };
	};
	const seen = () => tabVisible() && view.getVisible();

	return {
		/** Moves to the place in a moment, so the person can follow it there. */
		async move(place: CursorPlace, pressed = false) {
			if (!seen()) return hide();
			const mine = ++glide;
			const shown = open();
			// The view is still hidden, so a busy Mac may give its process no time to
			// load. The step must not wait for that, and showing it lets it run.
			await Promise.race([ready, delay(FIRST_DRAW_MS)]);
			if (mine !== glide || !seen()) return;
			const to = inWindow(place);
			const area = view.getBounds();
			const from = tip ?? {
				x: area.x + area.width / 2,
				y: area.y + area.height / 2,
			};
			put(from);
			shown.setVisible(true);
			if (!drawn) {
				await Promise.race([
					shown.webContents
						.executeJavaScript(
							"new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))",
						)
						.catch(() => {}),
					delay(FIRST_DRAW_MS),
				]);
				if (mine !== glide || !seen()) return;
				drawn = true;
			}
			light(false);
			if (Math.hypot(to.x - from.x, to.y - from.y) > 2)
				for (let step = 1; step <= GLIDE_STEPS; step++) {
					const eased = 1 - (1 - step / GLIDE_STEPS) ** 3;
					put({
						x: from.x + (to.x - from.x) * eased,
						y: from.y + (to.y - from.y) * eased,
					});
					await delay(STEP_MS);
					if (mine !== glide || !seen()) return;
				}
			light(pressed);
		},
		/** Follows a drag, which moves in small steps of its own. */
		follow(place: CursorPlace) {
			if (tip && seen()) put(inWindow(place));
		},
		hide,
		setOnPress(press: (() => void) | undefined) {
			onPress = press;
		},
		/** The tedi is done here: the view and its process go away. */
		end() {
			hide();
			onPress = undefined;
			const old = overlay;
			overlay = null;
			if (!old) return;
			over.remove(old);
			if (!old.webContents.isDestroyed()) old.webContents.close();
		},
	};
}
export type AgentCursor = ReturnType<typeof agentCursor>;
