import type { BrowserAction } from "@tedix/api-contract/schemas/machine-tool-inputs";
import {
	closedFields,
	isSecretField,
} from "@tedix/api-contract/utils/browser-ask";
import {
	drag,
	maskedPicture,
	type MouseStep,
	nativeAccess,
	type NativePage,
	pressKey,
} from "./browser-native";
import type { TabDownloads } from "./browser-downloads";
import type { AgentCursor } from "./browser-cursor";
import type { PagePasskeys } from "./browser-passkeys";
import { operatePage, type PageAnswer, type PagePoint } from "./browser-page";
import {
	SETTLE_MS,
	type SavedRecording,
	type TabRecorder,
} from "./browser-recording";
import { pageCaughtUp, scrollInputs } from "./page-drawn";
import { tabDiagnostics } from "./browser-diagnostics";
import { holdDebugger, releaseDebugger } from "./page-debugger";
import { computer } from "./computer";

type Action<Name extends BrowserAction["action"]> = Extract<
	BrowserAction,
	{ action: Name }
>;

// Targets of an earlier turn, or of an earlier share of the same page, are stale.
let epochs = 0;
const PAUSED = "Paused for human control. Wait for handback.";
const OFF_SITE = "Outside approved site";
const PASSKEY =
	"The page asks for a passkey. Only the person can use one. Request human control.";
const OFF_SCREEN =
	"The tab is not on screen, so nothing was done. Ask the person to bring it on screen in Tedix Desktop, then try again. Snapshot, click and type work meanwhile.";
const NEEDS_SCREEN = new Set<BrowserAction["action"]>([
	"hover",
	"press",
	"drag",
	"take_picture",
	"record_video",
]);
const OPENS_TABS = new Set<BrowserAction["action"]>([
	"click",
	"press",
	"select",
	"drag",
]);
/** Shorter than the caller waits for an answer. */
const PICK_MS = 95_000;
const WAIT_SECONDS = 10;
const MOUSE_EVENTS = {
	mouseMoved: "mouseMove",
	mousePressed: "mouseDown",
	mouseReleased: "mouseUp",
} as const;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
		/** A step begins that may open a tab, as a person's click may. */
		onAct: () => void;
		/** A site asks the person something, so the tedi stays paused. */
		asking: () => boolean;
		/** Asks the person for files; null when the tab could not be shown. */
		pickFiles: (multiple: boolean) => Promise<string[] | null>;
		recorder: TabRecorder;
		downloads: TabDownloads;
		/** Shows the person where the tedi acts. */
		cursor: AgentCursor;
		/** Refused while the tedi acts, so it can neither ask for nor use one. */
		passkeys: PagePasskeys;
		/** How wide the page is drawn; the mini player draws it smaller. */
		drawnWidth: () => number;
		/** The page can be pictured and gets real input. */
		drawn: () => boolean;
	},
) {
	let human = false;
	let busy = false;
	let picking = false;
	let ended = false;
	let epoch = ++epochs;
	/** The tedi's latest recording; the person's own never shows up here. */
	let recording: {
		saved: Promise<SavedRecording | null>;
		pause: () => void;
	} | null = null;
	/** The tedi's own mouse step on its way to the page. */
	let expected: (PagePoint & { type: string }) | null = null;
	host.passkeys.setRefused(true);
	let toldPasskey = false;
	const native = nativeAccess(page);
	const onSite = () => URL.parse(page.getURL())?.origin === origin;
	const diagnostics = tabDiagnostics(
		page,
		origin,
		() => !ended && !human && onSite(),
	);
	// The tedi's keys do not pass here; its mouse steps do.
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
		if (
			expected?.type === mouse.type &&
			Math.abs(expected.x - mouse.x) <= 1 &&
			Math.abs(expected.y - mouse.y) <= 1
		) {
			expected = null;
			return;
		}
		event.preventDefault();
		if (mouse.type === "mouseDown") host.onInput?.();
	}
	page.on("before-input-event", onKey);
	page.on("before-mouse-event", onMouse);
	// The cursor lies over the page: a press on it is a press on the page.
	host.cursor.setOnPress(() => {
		if (!human) host.onInput?.();
	});
	function transfer() {
		// Taking control never waits for the tedi's step in progress.
		if (human && (!onSite() || host.asking())) return;
		human = !human;
		host.passkeys.setRefused(!human);
		toldPasskey = false;
		diagnostics.clear();
		epoch = ++epochs;
		host.cursor.hide();
		// At once: the next picture of a busy Mac can come after a short turn.
		if (human && recording && recording === host.recorder.current)
			recording.pause();
		host.onTransfer();
	}

	function inPage(
		action: BrowserAction,
		{
			phase = "act",
			fields = false,
			gesture = false,
		}: {
			phase?: "aim" | "act" | "drop";
			fields?: boolean;
			gesture?: boolean;
		} = {},
	) {
		const code = `(${operatePage.toString()})(${JSON.stringify(action)},${JSON.stringify(origin)},${epoch},${isSecretField.toString()},${JSON.stringify(phase)},${fields})`;
		return page.executeJavaScriptInIsolatedWorld(
			101,
			[{ code }],
			gesture,
		) as Promise<PageAnswer>;
	}
	/** Why the step that began in this epoch may not go on. */
	function interrupted(started: number) {
		if (ended) return "The person ended your access to this tab.";
		if (started !== epoch) return PAUSED;
		return onSite() ? undefined : OFF_SITE;
	}
	/** Shows the person the element first. Says why the step may not go on. */
	async function aim(action: BrowserAction, started: number) {
		const place = await inPage(action, { phase: "aim" });
		if (typeof place !== "string" && "point" in place)
			await host.cursor.move(place, true);
		return interrupted(started);
	}
	/** The mouse on a page that lays itself out `width` wide. */
	function mouseOf({ send }: NativePage, width: number) {
		let held = false;
		return async (type: MouseStep, spot: PagePoint) => {
			const zoom = page.getZoomFactor();
			// Chromium wants the place as drawn, and the mini player draws the
			// page smaller. Zoom alone only rounds the page's width.
			const scale = host.drawnWidth() / width / zoom;
			const at =
				Math.abs(scale - 1) < 0.01
					? spot
					: { x: spot.x * scale, y: spot.y * scale };
			const point = { x: Math.round(at.x * zoom), y: Math.round(at.y * zoom) };
			if (type !== "mouseMoved") held = type === "mousePressed";
			expected = { type: MOUSE_EVENTS[type], ...point };
			try {
				await send("Input.dispatchMouseEvent", {
					type,
					...at,
					...(held ? { button: "left", buttons: 1 } : {}),
					// Pressed zero times, so letting go never counts as a click: a drag
					// that is given up lets go on the element it started on.
					...(type === "mouseMoved" ? {} : { button: "left", clickCount: 0 }),
				});
			} finally {
				expected = null;
			}
		};
	}
	/**
	 * Chromium drops clicks and keys until a new page has painted, and a page
	 * that loads in a hidden window never paints. A picture makes it paint.
	 */
	async function painted() {
		for (let tries = 0; tries < 10; tries++) {
			const picture = await Promise.race([
				page.capturePage(undefined, { stayHidden: true }).catch(() => null),
				delay(500).then(() => null),
			]);
			if (picture && !picture.isEmpty()) return true;
			await delay(50);
		}
		return false;
	}
	const NOT_PAINTED =
		"The page is not ready, so nothing was done. Wait, then try again.";
	const OPENS_FILE =
		"This asks for a file. Use upload with the control's target.";

	const hover = (action: Action<"hover">, started: number) =>
		native(async (access) => {
			const place = await inPage(action);
			if (typeof place === "string" || !("point" in place)) return place;
			await host.cursor.move(place);
			const stop = interrupted(started);
			if (stop) return stop;
			await mouseOf(access, place.width)("mouseMoved", place.point);
			return "Hovering. Take a snapshot to see what it shows.";
		});

	const press = (action: Action<"press">, started: number) =>
		native(async (access) => {
			if (action.target !== undefined) {
				const stop = await aim(action, started);
				if (stop) return stop;
			}
			if (!(await painted())) return NOT_PAINTED;
			const fields = (await closedFields(access.send)).length > 0;
			const ready = await inPage(action, { fields });
			if (typeof ready === "string") return ready;
			const stop = interrupted(started);
			if (stop) return stop;
			await pressKey(access, action.key);
			await delay(50);
			return access.chooser() ? OPENS_FILE : `Pressed ${action.key}`;
		});

	const dragTo = (action: Action<"drag">, started: number) =>
		native(async (access) => {
			if (!(await painted())) return NOT_PAINTED;
			const start = await inPage(action);
			if (typeof start === "string" || !("point" in start)) return start;
			await host.cursor.move(start, true);
			const stop = interrupted(started);
			if (stop) return stop;
			return drag(
				access,
				mouseOf(access, start.width),
				(point) => host.cursor.follow({ point, width: start.width }),
				start.point,
				async () => {
					const stop = interrupted(started);
					if (stop) return stop;
					const end = await inPage(action, { phase: "drop" });
					return typeof end === "string" || !("point" in end)
						? String(end)
						: end.point;
				},
				() => interrupted(started) !== undefined,
			);
		});

	async function waitFor(action: Action<"wait_for">, started: number) {
		const seconds = action.seconds ?? WAIT_SECONDS;
		const until = Date.now() + seconds * 1000;
		do {
			const stop = interrupted(started);
			if (stop) return stop;
			// A page that is loading may not answer; the next look asks the new one.
			const found = await Promise.race([
				inPage(action).catch(() => ""),
				delay(1000).then(() => ""),
			]);
			if (found) return found;
			await delay(250);
		} while (Date.now() < until);
		return `Not there after ${seconds} seconds. Take a snapshot to see the page.`;
	}

	/** The page's size and what a picture for the tedi must leave out. */
	async function lookWith(access: Pick<NativePage, "send">, tab: string) {
		const look = await inPage({ action: "take_picture", tab });
		if (typeof look === "string" || !("hidden" in look)) return String(look);
		look.hidden.push(...(await closedFields(access.send)));
		return look;
	}

	const screenshot = (action: Action<"take_picture">, started: number) =>
		native(async (access) => {
			const look = () => lookWith(access, action.tab);
			await painted();
			// A picture can still show the page where it was just before, so it
			// counts only once the page has looked the same for a while.
			let seen = "";
			for (let attempt = 0; attempt < 5; attempt++) {
				const inputs = scrollInputs(page);
				const before = await look();
				if (typeof before === "string") return before;
				if (JSON.stringify(before) !== seen) {
					seen = JSON.stringify(before);
					await delay(SETTLE_MS);
					continue;
				}
				const picture = await Promise.race([
					page.capturePage(undefined, { stayHidden: true }),
					delay(5000).then(() => undefined),
				]);
				if (!picture || !(await pageCaughtUp(page))) break;
				const after = await look();
				const stop = interrupted(started);
				if (stop) return stop;
				// What moved meanwhile may be somewhere else in the picture.
				if (JSON.stringify(after) !== seen || inputs !== scrollInputs(page))
					continue;
				const masked = maskedPicture(picture, before.hidden, before.width);
				if (masked) return masked;
				break;
			}
			return "No picture could be taken now. Use snapshot, or try again.";
		});

	async function upload(action: Action<"upload">, started: number) {
		if (picking) return "The person is still being asked for a file.";
		const unaimed = await aim(action, started);
		if (unaimed) return unaimed;
		const asked = await native(async (access) => {
			const clicked = await inPage(action, { gesture: true });
			if (clicked !== "Clicked") return String(clicked);
			for (let tries = 0; tries < 30 && !access.chooser(); tries++)
				await delay(50);
			const chooser = access.chooser();
			if (!chooser) return "Clicked, but the page did not ask for a file.";
			const { frameTree } = await access.send("Page.getFrameTree");
			return chooser.backendNodeId && chooser.frameId === frameTree.frame.id
				? { ...chooser, backendNodeId: chooser.backendNodeId }
				: "The page wants a file in a way only the person can give. Request human control.";
		});
		if (typeof asked === "string") return asked;
		const stop = interrupted(started);
		if (stop) return stop;
		picking = true;
		const answer = host
			.pickFiles(asked.mode === "selectMultiple")
			.then(async (files) => {
				const stop = interrupted(started);
				if (stop) return stop;
				if (!files)
					return "The tab is not on screen. Ask the person to open it, then try again.";
				if (!files.length) return "The person chose no file.";
				await native(({ send }) =>
					send("DOM.setFileInputFiles", {
						files,
						backendNodeId: asked.backendNodeId,
					}),
				);
				return `The person added ${files.length === 1 ? "a file" : `${files.length} files`}. Take a snapshot to see the page.`;
			})
			.catch(() => "The file could not be added. Take a fresh snapshot.")
			.finally(() => {
				picking = false;
			});
		return Promise.race([
			answer,
			delay(PICK_MS).then(
				() =>
					"The person has not picked a file yet. If they still do, it is added to the page. Take a snapshot later to check.",
			),
		]);
	}

	async function download(action: Action<"download">, started: number) {
		const result = await host.downloads.byTedi(async () =>
			String(await inPage(action)),
		);
		// The tedi hears it once it may go on.
		if (started !== epoch && !ended) host.downloads.leaveNotice(result);
		return result;
	}

	/** Adds what the tedi has not heard yet about a download or a passkey. */
	function withNotice(action: BrowserAction, result: string) {
		if (action.action === "take_picture") return result;
		let notice = host.downloads.takeNotice();
		if (host.passkeys.waiting && !toldPasskey) {
			toldPasskey = true;
			notice = `${notice} ${PASSKEY}`.trim();
		}
		if (!notice) return result;
		return action.action === "snapshot" && result.startsWith("{")
			? JSON.stringify({ notice, ...JSON.parse(result) })
			: `${result} ${notice}`;
	}

	async function startRecording(tab: string) {
		if (host.recorder.current)
			return "This tab is being recorded already. One recording runs at a time.";
		// Beside the tedi's steps, which hold the connection one at a time.
		const user = {};
		const send: NativePage["send"] = (method, params) =>
			page.debugger.sendCommand(method, params);
		const next = await host.recorder.start(async () => {
			const started = epoch;
			// Nothing is recorded while the person has control or after the share.
			if (human || interrupted(started)) return null;
			holdDebugger(page, user);
			const look = await lookWith({ send }, tab);
			// `turn` tells apart two looks with the person's control in between.
			return typeof look === "string" || human || interrupted(started)
				? null
				: { ...look, turn: started };
		});
		if (!next || typeof next === "string") {
			releaseDebugger(page, user);
			return next
				? `This page could not be recorded: ${next} Try again in a moment.`
				: "This tab is being recorded already. One recording runs at a time.";
		}
		recording = next;
		if (ended) void next.stop();
		void next.saved.then(() => releaseDebugger(page, user));
		return "Recording this tab. Call stop_recording when done; it also ends with your access, and after 30 minutes. It pauses while the person has control.";
	}
	async function stopRecording() {
		if (!recording) return "You are not recording this tab.";
		// The result of the last step is still on its way into the video.
		await delay(700);
		const { saved } = recording;
		if (recording === host.recorder.current) void host.recorder.stop();
		const video = await saved;
		return video
			? `Saved ${video.seconds} seconds of video on this ${computer} as ${video.path}`
			: "The recording could not be saved.";
	}

	async function perform(action: BrowserAction, started: number) {
		if (NEEDS_SCREEN.has(action.action) && !host.drawn()) return OFF_SCREEN;
		if (OPENS_TABS.has(action.action)) host.onAct();
		switch (action.action) {
			case "console":
				return diagnostics.console(action.text);
			case "network":
				return diagnostics.network(action.failedOnly);
			case "click":
			case "type":
			case "select":
				return (await aim(action, started)) ?? inPage(action);
			case "hover":
				return hover(action, started);
			case "press":
				return press(action, started);
			case "drag":
				return dragTo(action, started);
			case "wait_for":
				return waitFor(action, started);
			case "take_picture":
				return screenshot(action, started);
			case "upload":
				return upload(action, started);
			case "download":
				return download(action, started);
			case "record_video":
				return startRecording(action.tab);
			case "stop_recording":
				return stopRecording();
			default:
				return inPage(action);
		}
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
			diagnostics.stop();
			if (recording && recording === host.recorder.current)
				void host.recorder.stop();
			host.downloads.dropTedi();
			if (page.isDestroyed()) return;
			host.passkeys.setRefused(false);
			host.cursor.end();
			page.off("before-input-event", onKey);
			page.off("before-mouse-event", onMouse);
		},
		async run(action: BrowserAction) {
			if (human) return PAUSED;
			if (busy) return "Browser busy";
			if (action.action === "close") return host.onClose();
			if (action.action === "handoff") {
				transfer();
				return "Waiting for human control to finish";
			}
			if (!onSite()) return OFF_SITE;
			busy = true;
			const started = epoch;
			try {
				if (!(await host.passkeys.ready()))
					return "Passkeys could not be turned off for this tab, so nothing was done. Request human control.";
				const stop = interrupted(started);
				if (stop) return stop;
				const result = await perform(action, started);
				if (ended) return "The person ended your access to this tab.";
				return started === epoch ? withNotice(action, String(result)) : PAUSED;
			} finally {
				busy = false;
			}
		},
	};
}
