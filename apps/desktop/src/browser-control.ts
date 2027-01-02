import { setTimeout as wait } from "node:timers/promises";
import type { BrowserAction } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { MACHINE_TOOL_RESULT_MAX_CHARS } from "@tedix/api-contract/schemas/machine-constants";
import { closedFields } from "@tedix/api-contract/utils/browser-ask";
import { isSecretField } from "@tedix/api-contract/utils/browser-secret-field";
import {
	drag,
	maskedPicture,
	type MouseStep,
	nativeAccess,
	type NativePage,
	pressKey,
} from "./browser-native";
import type { TabConfirm } from "./browser-confirm";
import type { TabDownloads } from "./browser-downloads";
import type { AgentCursor } from "./browser-cursor";
import type { PagePasskeys } from "./browser-passkeys";
import {
	operatePage,
	type PageAnswer,
	type PagePoint,
	type PageStep,
} from "./browser-page";
import { browserNetworkRefusal } from "./browser-public-network";
import {
	SETTLE_MS,
	type SavedRecording,
	type TabRecorder,
} from "./browser-recording";
import { pageCaughtUp, scrollInputs } from "./page-drawn";
import { type BrowserRequestGate, tabDiagnostics } from "./browser-diagnostics";
import { holdDebugger, releaseDebugger } from "./page-debugger";
import { computer } from "./computer";

type Action<Name extends BrowserAction["action"]> = Extract<
	BrowserAction,
	{ action: Name }
>;

// Targets of an earlier turn, or of an earlier share of the same page, are stale.
let epochs = 0;
const PAUSED = "Paused for human control. Wait for handback.";
const AT_PASSWORD =
	"Paused for human control. The page has a password or code field selected, which only the person can use. The tab tells them so: ask them to sign in and hand back.";
const SHARED_PAUSED =
	"Paused for human control. Wait for the person to ask you to continue in chat.";
const SHARED_AT_SECRET =
	"Paused for human control. Only the person can use the selected password, code or card field. Ask them to finish and leave the field before asking you to continue in chat.";
const CHANGED =
	"The page changed before this step, so nothing was done. Take a fresh snapshot.";
const NAVIGATED =
	"The tab navigated during this step. Take a fresh snapshot before continuing; the step may already have happened.";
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
/** From the start of a step, including a file picker or recording consent. */
const CALL_MS = 112_000;
const WAIT_SECONDS = 10;
const SNAPSHOT_WAIT_MS = 2_000;
const PAGE_LOADING =
	"The page is loading. Take a fresh snapshot once it opens.";
const MOUSE_EVENTS = {
	mouseMoved: "mouseMove",
	mousePressed: "mouseDown",
	mouseReleased: "mouseUp",
} as const;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** What a video of the tab must show before the next step. */
const SHOWN = new Set<BrowserAction["action"]>([
	"click",
	"press",
	"select",
	"drag",
	"upload",
	"download",
	"type",
	"hover",
	"scroll",
]);
// Success answers from the page and native key handler, not refusals.
const SNAPSHOT_AFTER: Partial<Record<BrowserAction["action"], RegExp>> = {
	click: /^Clicked(?:$| “)/,
	type: /^Typed$/,
	press: /^Pressed /,
	select: /^Selected /,
	scroll: /^Scrolled\./,
};

/**
 * A tedi's use of one page. Only an agent-opened, protected profile tab can
 * change sites. A newer message can resume a paused workspace tab.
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
		/** A person's own tab can resume from a new chat message. */
		shared?: true;
		/** This tab can be read without having been on screen. */
		background?: boolean;
		/** This agent-opened tab can navigate across public HTTPS sites. */
		publicSites?: true;
		/** A remembered share found by list starts with the person's last input. */
		startWithPersonAt?: number;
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
		/** Asks the person before recording a private tab. */
		confirm: TabConfirm;
		/** Checks requests from an agent-opened tab. */
		allowsRequest?: BrowserRequestGate;
		/** A new tab has no earlier consent to record. */
		askToRecord?: boolean;
	},
) {
	let human = host.startWithPersonAt !== undefined;
	let personAt = host.startWithPersonAt ?? 0;
	let latestMessageAt = 0;
	const paused = host.shared ? SHARED_PAUSED : PAUSED;
	const atSecret = host.shared ? SHARED_AT_SECRET : AT_PASSWORD;
	/** The person has control because a password field is selected. */
	let atPassword = false;
	let busy = false;
	/** When the caller of the step under way stops waiting. */
	let callEnds = 0;
	const left = () => Math.max(1000, callEnds - Date.now());
	let picking = false;
	let ended = false;
	let epoch = ++epochs;
	/** The tedi's latest recording; the person's own never shows up here. */
	let recording: {
		saved: Promise<SavedRecording | null>;
		pause: () => void;
		step: (ms: number) => Promise<void>;
	} | null = null;
	/** The tedi's own mouse step on its way to the page. */
	let expected: (PagePoint & { type: string }) | null = null;
	host.passkeys.setRefused(!human);
	let toldPasskey = false;
	const native = nativeAccess(page);
	const allowedSite = (url: URL) =>
		host.publicSites
			? url.protocol === "https:" && !browserNetworkRefusal(url.href)
			: url.origin === origin;
	const currentOrigin = () =>
		host.publicSites ? (URL.parse(page.getURL())?.origin ?? "") : origin;
	const onSite = () => {
		const url = URL.parse(page.getURL());
		return url !== null && allowedSite(url);
	};
	const diagnostics = tabDiagnostics(
		page,
		currentOrigin,
		() => !ended && !human && onSite(),
		host.allowsRequest,
	);
	let navigationEpoch = 0;
	let navigationCount = 0;
	let httpError: number | undefined;
	let browserError: string | undefined;
	function committed(_event: Electron.Event, url: string, status: number) {
		if (url.startsWith("chrome-error:")) return;
		browserError = undefined;
		httpError = status >= 400 ? status : undefined;
	}
	function failed(
		_event: Electron.Event,
		code: number,
		description: string,
		url: string,
		main: boolean,
	) {
		const target = URL.parse(url);
		if (!main || code === -3 || !target || !allowedSite(target)) return;
		browserError = `The browser could not load the page (${description}).`;
	}
	function loadIssue() {
		if (ended || page.isDestroyed()) return;
		if (browserError) return browserError;
		const url = URL.parse(page.getURL());
		if (!url || !allowedSite(url)) return;
		if (httpError) return `${url.host} returned HTTP ${httpError}.`;
		// LinkedIn can send the tab to its not-found page with a successful status.
		if (
			["www.linkedin.com", "linkedin.com"].includes(url.hostname) &&
			(url.pathname === "/404/" || url.pathname === "/404")
		)
			return `LinkedIn opened its not-found page (${url.host}${url.pathname}).`;
	}
	function navigated(
		event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
	) {
		if (!event.isMainFrame) return;
		navigationCount++;
		if (!event.isSameDocument && !event.url?.startsWith("chrome-error:")) {
			browserError = undefined;
			httpError = undefined;
		}
		if (host.publicSites && !event.isSameDocument) {
			navigationEpoch = ++epochs;
			epoch = navigationEpoch;
			host.confirm.cancel();
			host.cursor.hide();
			diagnostics.clear();
		}
	}
	page.on("did-start-navigation", navigated);
	page.on("did-navigate", committed);
	page.on("did-fail-load", failed);
	// The tedi's keys do not pass here; its mouse steps do.
	function personInput() {
		if (host.shared) personAt = Math.max(Date.now(), latestMessageAt);
		if (!human) host.onInput?.();
	}
	function onKey(event: Electron.Event, input: Electron.Input) {
		const block = !human && !host.shared;
		if (
			input.type === "keyDown" &&
			!["Meta", "Control", "Alt", "Shift"].includes(input.key)
		)
			personInput();
		if (block || !human) event.preventDefault();
	}
	function onMouse(event: Electron.Event, mouse: Electron.MouseInputEvent) {
		if (
			expected?.type === mouse.type &&
			Math.abs(expected.x - mouse.x) <= 1 &&
			Math.abs(expected.y - mouse.y) <= 1
		) {
			expected = null;
			return;
		}
		const block = !human && !host.shared;
		if (mouse.type === "mouseDown") personInput();
		if (block || !human) event.preventDefault();
	}
	page.on("before-input-event", onKey);
	page.on("before-mouse-event", onMouse);
	// The cursor lies over the page: a press on it is a press on the page.
	host.cursor.setOnPress(personInput);
	function transfer(forPassword = false, fromChat = false) {
		// Taking control never waits for the tedi's step in progress.
		if (human && (!onSite() || host.asking())) return;
		human = !human;
		if (human && host.shared) personAt = Math.max(Date.now(), latestMessageAt);
		// Handed back, the page must not keep the password field selected.
		if (!human && atPassword && !fromChat) void passwordSelected(true);
		atPassword = human && forPassword;
		host.confirm.cancel();
		host.confirm.clear();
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
			gesture = false,
			...step
		}: Partial<PageStep> & { gesture?: boolean } = {},
	) {
		const how: PageStep = {
			phase: "act",
			closedFields: false,
			...step,
		};
		const code = `(${operatePage.toString()})(${JSON.stringify(action)},${JSON.stringify(currentOrigin())},${epoch},${isSecretField.toString()},${JSON.stringify(how)})`;
		return page.executeJavaScriptInIsolatedWorld(
			101,
			[{ code }],
			gesture,
		) as Promise<PageAnswer>;
	}
	/** Whether a secret field is selected; `leave` ends that for manual handback. */
	async function passwordSelected(leave = false) {
		return page.executeJavaScriptInIsolatedWorld(102, [
			{
				code: `((secret)=>{let field=document.activeElement;while(field?.shadowRoot?.activeElement)field=field.shadowRoot.activeElement;if(!field?.matches("input,select,textarea,[contenteditable]")||!secret(field,new WeakSet()))return false;if(${leave})field.blur();return true})(${isSecretField.toString()})`,
			},
		]) as Promise<boolean>;
	}
	/** Why the step that began in this epoch may not go on. */
	function interrupted(started: number) {
		if (ended) return "The person ended your access to this tab.";
		if (started !== epoch)
			return epoch === navigationEpoch ? NAVIGATED : paused;
		return onSite() ? undefined : OFF_SITE;
	}
	async function stopForSecret(started: number) {
		const atField = await Promise.race([
			passwordSelected().catch(() => false),
			delay(1000).then(() => false),
		]);
		const stop = interrupted(started);
		if (stop) return stop;
		if (atField) {
			transfer(true);
			return atSecret;
		}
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
			const ready = await inPage(action, { closedFields: fields });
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
			if (typeof start === "string") return start;
			if (!("point" in start)) return CHANGED;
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
					if (typeof end === "string") return end;
					return "point" in end ? end.point : CHANGED;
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

	const screenshot = (
		action: Action<"take_picture">,
		started: number,
		largePicture: boolean,
	) =>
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
				const masked = maskedPicture(
					picture,
					before.hidden,
					before.width,
					undefined,
					largePicture,
				);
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
			if (typeof clicked !== "string") return CHANGED;
			if (clicked !== "Clicked") return clicked;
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
			delay(Math.min(PICK_MS, left())).then(
				() =>
					"The person has not picked a file yet. If they still do, it is added to the page. Take a snapshot later to check.",
			),
		]);
	}

	async function download(action: Action<"download">, started: number) {
		const result = await host.downloads.byTedi(async () => {
			const clicked = await inPage(action);
			return typeof clicked === "string" ? clicked : CHANGED;
		}, left);
		// The tedi hears it once it may go on.
		if (started !== epoch && !ended) host.downloads.leaveNotice(result);
		return result;
	}

	async function readSnapshot(action: Action<"snapshot">, started: number) {
		const until = Date.now() + SNAPSHOT_WAIT_MS;
		const navigation = navigationCount;
		while (true) {
			const stop = interrupted(started);
			if (stop) return stop;
			if (navigation !== navigationCount) return NAVIGATED;
			const issue = loadIssue();
			if (issue) return issue;
			if (!page.isLoadingMainFrame()) {
				const beforeRead = await stopForSecret(started);
				if (beforeRead) return beforeRead;
				if (navigation !== navigationCount) return NAVIGATED;
				const read = await inPage(action).catch((error) => {
					const stop = interrupted(started);
					if (stop) return stop;
					throw error;
				});
				const afterRead = interrupted(started);
				if (afterRead) return afterRead;
				if (navigation !== navigationCount) return NAVIGATED;
				if (typeof read !== "string" || !read.startsWith("{")) return read;
				const { text, controls } = JSON.parse(read);
				// Controls-only reads and text pagination can be empty by design.
				if (typeof text !== "string" || text.trim() || action.textFrom)
					return read;
				if (Date.now() >= until)
					return controls?.length
						? read
						: "The page opened but has no readable text or controls yet. Take a fresh snapshot.";
			}
			if (Date.now() >= until) return PAGE_LOADING;
			await delay(100);
		}
	}

	async function snapshotAfter(tab: string, started: number, result: string) {
		// Let the page handle the input, including a navigation it triggered.
		await delay(SETTLE_MS);
		const canRead = () =>
			!page.isDestroyed() &&
			!interrupted(started) &&
			!page.isLoadingMainFrame() &&
			!loadIssue() &&
			!host.asking() &&
			!host.confirm.waiting &&
			!host.passkeys.waiting;
		if (!canRead()) return;
		const navigation = navigationCount;
		const timer = new AbortController();
		try {
			const timeout = wait(1000, null, { signal: timer.signal });
			const selected = await Promise.race([passwordSelected(), timeout]);
			if (selected !== false || navigation !== navigationCount || !canRead())
				return;
			const read = await Promise.race([
				inPage({ action: "snapshot", tab }),
				timeout,
			]);
			if (
				typeof read !== "string" ||
				!read.startsWith("{") ||
				navigation !== navigationCount ||
				!canRead()
			)
				return;
			const combined = JSON.stringify({ result, ...JSON.parse(read) });
			if (combined.length <= MACHINE_TOOL_RESULT_MAX_CHARS) return combined;
		} catch {
			// A renderer that went away must not lose the step's result.
		} finally {
			timer.abort();
		}
	}

	/** Adds what the tedi has not heard yet about a download or a passkey. */
	function withNotice(
		action: BrowserAction,
		result: string,
		hasSnapshot: boolean,
	) {
		if (action.action === "take_picture") return result;
		let notice = host.downloads.takeNotice();
		if (host.passkeys.waiting && !toldPasskey) {
			toldPasskey = true;
			notice = `${notice} ${PASSKEY}`.trim();
		}
		if (!notice) return result;
		return hasSnapshot && result.startsWith("{")
			? JSON.stringify({ notice, ...JSON.parse(result) })
			: `${result} ${notice}`;
	}

	async function startRecording(tab: string, started: number) {
		if (host.recorder.current)
			return "This tab is being recorded already. One recording runs at a time.";
		if (host.askToRecord) {
			const answer = await host.confirm.ask();
			const stop = interrupted(started);
			if (stop) return stop;
			if (answer !== "allow") return "The person did not allow recording.";
		}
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
		return "Recording this tab. Call stop_recording when done. The video ends after at most 30 minutes, or when your access ends. It pauses while the person has control.";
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

	async function perform(
		action: BrowserAction,
		started: number,
		largePicture: boolean,
	) {
		if (OPENS_TABS.has(action.action)) host.onAct();
		switch (action.action) {
			case "navigate": {
				if (!host.publicSites)
					return JSON.stringify({
						error:
							"This tab stays on its approved site. Open a new tab instead.",
					});
				const refusal = browserNetworkRefusal(action.url);
				if (refusal) return JSON.stringify({ error: refusal });
				try {
					await page.loadURL(action.url);
					return JSON.stringify({
						origin: currentOrigin(),
						notice: "Navigated. Take a fresh snapshot.",
					});
				} catch {
					return JSON.stringify({
						error: "The address could not be loaded. Take a fresh snapshot.",
					});
				}
			}
			case "console":
				return diagnostics.console(action.text);
			case "network":
				return diagnostics.network(action.failedOnly);
			case "click":
			case "type":
			case "select": {
				const stop = await aim(action, started);
				if (stop) return stop;
				const done = await inPage(action);
				return typeof done === "string" ? done : CHANGED;
			}
			case "hover":
				return hover(action, started);
			case "press":
				return press(action, started);
			case "drag":
				return dragTo(action, started);
			case "wait_for":
				return waitFor(action, started);
			case "take_picture":
				return screenshot(action, started, largePicture);
			case "upload":
				return upload(action, started);
			case "download":
				return download(action, started);
			case "record_video":
				return startRecording(action.tab, started);
			case "stop_recording":
				return stopRecording();
			default:
				return inPage(action);
		}
	}
	return {
		loadIssue,
		get human() {
			return human;
		},
		/** The person has control because a password field is selected. */
		get atPassword() {
			return atPassword;
		},
		onSite,
		allows: (url: URL) => human || allowedSite(url),
		transfer: () => transfer(),
		/** A view that left the screen cannot finish a pending agent step. */
		interrupt() {
			epoch = ++epochs;
			host.confirm.cancel();
			host.cursor.hide();
			if (recording && recording === host.recorder.current) recording.pause();
		},
		/** Ends the tedi's use for good, also of an answer still on its way. */
		end() {
			ended = true;
			host.confirm.cancel();
			host.confirm.clear();
			diagnostics.stop();
			page.off("did-start-navigation", navigated);
			page.off("did-navigate", committed);
			page.off("did-fail-load", failed);
			if (recording && recording === host.recorder.current)
				void host.recorder.stop();
			host.downloads.dropTedi();
			if (page.isDestroyed()) return;
			host.passkeys.setRefused(false);
			host.cursor.end();
			page.off("before-input-event", onKey);
			page.off("before-mouse-event", onMouse);
		},
		async run(
			action: BrowserAction,
			largePicture = false,
			browserMessageAt = 0,
		) {
			if (ended) return "The person ended your access to this tab.";
			if (host.shared) {
				if (browserMessageAt && browserMessageAt < latestMessageAt)
					return "A newer message has already used this tab. Continue from that message.";
				latestMessageAt = Math.max(latestMessageAt, browserMessageAt);
			}
			const canResume = () =>
				host.shared &&
				browserMessageAt > personAt &&
				browserMessageAt === latestMessageAt &&
				action.action !== "handoff" &&
				action.action !== "close" &&
				onSite() &&
				!host.asking() &&
				!host.passkeys.waiting &&
				!host.confirm.waiting;
			if (human && !canResume()) return atPassword ? atSecret : paused;
			if (busy) return "Browser busy";
			if (action.action === "close") return host.onClose();
			if (action.action === "handoff") {
				transfer();
				return "Waiting for human control to finish";
			}
			if (action.action === "snapshot" && !human && host.background) {
				const issue = loadIssue();
				if (issue) return issue;
			}
			if (host.confirm.waiting)
				return "The tab is asking the person about the last step. Wait, then take a snapshot.";
			if (!onSite()) return OFF_SITE;
			if (
				host.publicSites &&
				page.isLoadingMainFrame() &&
				!(host.background && action.action === "snapshot")
			)
				return PAGE_LOADING;
			busy = true;
			callEnds = Date.now() + CALL_MS;
			try {
				if (human) {
					const before = epoch;
					const blocked = await Promise.race([
						passwordSelected().catch(() => null),
						delay(1000).then(() => null),
					]);
					const stop = interrupted(before);
					if (stop || !canResume() || !human) return stop ?? paused;
					if (blocked === null)
						return "The page is not ready. Try a snapshot again once it loads.";
					if (blocked) {
						atPassword = true;
						host.onTransfer();
						return atSecret;
					}
					transfer(false, true);
				}
				const started = epoch;
				if (!(await host.passkeys.ready()))
					return "Passkeys could not be turned off for this tab, so nothing was done. Request human control.";
				if (host.background && action.action === "snapshot") {
					const read = String(await readSnapshot(action, started));
					const stop = interrupted(started);
					if (stop) return atPassword && read === atSecret ? atSecret : stop;
					return withNotice(action, read, true);
				}
				let stop = await stopForSecret(started);
				if (stop) return stop;
				if (NEEDS_SCREEN.has(action.action) && !host.drawn()) return OFF_SCREEN;
				if (action.action === "download") stop = host.downloads.noPlace();
				if (stop) return stop;
				const result = String(await perform(action, started, largePicture));
				if (
					SHOWN.has(action.action) &&
					recording &&
					recording === host.recorder.current
				)
					await recording.step(left());
				const step = action.action;
				const snapshot =
					"tab" in action && SNAPSHOT_AFTER[step]?.test(result)
						? await snapshotAfter(action.tab, started, result)
						: undefined;
				if (ended) return "The person ended your access to this tab.";
				return started === epoch ||
					(epoch === navigationEpoch && action.action === "navigate")
					? withNotice(
							action,
							snapshot ?? result,
							Boolean(snapshot) || step === "snapshot",
						)
					: (interrupted(started) ?? paused);
			} finally {
				busy = false;
			}
		},
	};
}
