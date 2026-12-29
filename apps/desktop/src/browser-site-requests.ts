import { randomUUID } from "node:crypto";
import { app, type BaseWindow, Menu, shell, systemPreferences } from "electron";
import { icons, NARROW_ROW_HEIGHT, ROW_HEIGHT } from "./browser-chrome";
import type { Submission } from "./browser-sending";
import {
	type SiteFeature,
	siteAccessOf,
	siteFeatures,
} from "./browser-site-access";
import { computer } from "./computer";

const LINK = "https://controls.invalid/site";
/** A click meant for the page must not answer a question that just appeared. */
const SETTLE_MS = 500;
/** One click or key opens one tab, as in Chrome, and only this soon after it. */
const GESTURE_MS = 5000;
/** macOS may be asking the person about the location meanwhile. */
const LOCATION_MS = 20_000;
const MAC_SETTINGS =
	"x-apple.systempreferences:com.apple.preference.security?Privacy_";

/** The button in the address field that shows and changes a site's answers. */
export const siteButton = `<a class="site" id="site" role="button" href="${LINK}" hidden><span id="lock" hidden>${icons.lock}</span><span id="globe" hidden>${icons.globe}</span></a>`;
/** The row under the toolbar in which a site asks, or a refusal is explained. */
export const siteRow = `<div class="row" id="ask-site" hidden>
<span class="banner-text" id="ask-site-text" role="alert"></span>
<a class="action" id="ask-site-no"></a>
<a class="action primary" id="ask-site-yes"></a>
<a class="icon" id="ask-site-close" aria-label="Dismiss" title="Dismiss">${icons.close}</a>
</div>`;

const labels: Record<SiteFeature, string> = {
	camera: "Camera",
	microphone: "Microphone",
	location: "Location",
	clipboard: "Clipboard",
};
/** Follows "wants to" or "blocked … from". */
const uses = (features: readonly SiteFeature[], ing = false) => {
	if (features[0] === "location")
		return ing ? "knowing your location" : "know your location";
	if (features[0] === "clipboard")
		return ing ? "seeing what you copied" : "see what you copied";
	return `${ing ? "using" : "use"} your ${features.join(" and ")}`;
};

/** These give a site nothing it could misuse. */
const harmless = new Set([
	// The page's own view is all it can fill.
	"fullscreen",
	"persistent-storage",
	"screen-wake-lock",
	// Tabs do not block another site's cookies, so this adds nothing.
	"storage-access",
	"top-level-storage-access",
]);
/** What Tedix tabs do not offer, after "… can’t". */
const unavailable: Record<string, string> = {
	notifications: "send notifications. They would look like messages from Tedix",
	"display-capture": "share your screen from a Tedix tab yet",
	hid: "use a connected device from a Tedix tab",
	usb: "use a USB device from a Tedix tab",
	serial: "use a connected device from a Tedix tab",
	midi: "use a music device from a Tedix tab",
	midiSysex: "use a music device from a Tedix tab",
	fileSystem: `change files on this ${computer} from a Tedix tab`,
	"local-fonts": "see your fonts in a Tedix tab",
	"idle-detection": "see when you are away in a Tedix tab",
	keyboardLock: "take over the keyboard in a Tedix tab",
	"window-management": "arrange windows from a Tedix tab",
};

const webOnly = new Set([
	"about:",
	"blob:",
	"chrome:",
	"chrome-error:",
	"data:",
	"devtools:",
	"file:",
	"filesystem:",
	"http:",
	"https:",
	"javascript:",
	"view-source:",
]);
/** An address that another app opens, such as a meeting or a mail. */
export function opensAnotherApp(value: string) {
	const url = URL.parse(value);
	return Boolean(url && !webOnly.has(url.protocol));
}

/** The devices macOS keeps from Tedix, after asking the person itself. */
async function blockedByMac(features: readonly SiteFeature[]) {
	if (process.platform !== "darwin") return [];
	const blocked: SiteFeature[] = [];
	for (const device of features) {
		if (device !== "camera" && device !== "microphone") continue;
		const status = systemPreferences.getMediaAccessStatus(device);
		if (status === "granted") continue;
		// Tedix is listed in System Settings only once it has asked.
		const allowed =
			status === "not-determined" &&
			(await systemPreferences.askForMediaAccess(device).catch(() => false));
		if (!allowed) blocked.push(device);
	}
	return blocked;
}

type Row = {
	id: string;
	text: string;
	yes?: { label: string; title?: string; run: () => void };
	no?: { label: string; title?: string; run: () => void };
	/** What the cross does; a question has none, since Block answers it. */
	close?: () => void;
};
/** A question as it reads at its turn; null when nothing is left to ask. */
type Words = () => {
	text: string;
	yes: { label: string; title?: string };
	no: { label: string; title?: string };
} | null;
type Host = {
	/** Runs code in the toolbar's document. */
	update: (code: string) => void;
	/** The row came, went or changed. */
	onRow: () => void;
	/** The window that holds the tab, for the menu. */
	window: () => BaseWindow;
	/** The name of the tedi that has control now; null while the person does. */
	tedi: () => string | null;
	/** Gives the person control, and brings the tab forward. */
	pauseTedi: () => void;
	/** Gives control back after the answer. */
	resumeTedi: () => void;
	/** Tells the tedi something with its next step. */
	tellTedi: (message: string) => void;
	/** Whether the person just allowed this very form, for a new tab. */
	maySend: (sent: Submission) => boolean;
	/** Whether a tab may show this address. */
	canOpen: (url: string) => boolean;
	/**
	 * Opens a tab of the same profile, for a page Chromium made or an address.
	 * It stays behind this one while a tedi works here.
	 */
	openTab?: (
		from: { webContents: Electron.WebContents } | { url: string },
		background: boolean,
	) => Electron.WebContents;
	/** Settings every page of a tab starts with. */
	webPreferences?: Electron.WebPreferences;
};

/** The names Chromium and pages use for what a site can be allowed. */
function featureOf(name: string): SiteFeature | undefined {
	if (name === "camera" || name === "microphone") return name;
	if (name.startsWith("geolocation")) return "location";
	return /^(deprecated-sync-)?clipboard-read$/.test(name)
		? "clipboard"
		: undefined;
}
const mediaFeatures = { video: "camera", audio: "microphone" } as const;
const mediaFeature = (type?: string) =>
	type === "video" || type === "audio" ? mediaFeatures[type] : undefined;

const tabs = new WeakMap<Electron.WebContents, SiteRequests>();
/** The computer gave a position once, so it will again. */
let locationWorks = false;

/** Sends every request of a profile to the tab that it comes from. */
export function guardSiteRequests(session: Electron.Session) {
	session.setPermissionRequestHandler((page, permission, callback, details) => {
		const requests = tabs.get(page);
		if (!requests) return callback(false);
		void requests
			.decide(permission, {
				mediaTypes: "mediaTypes" in details ? details.mediaTypes : undefined,
				externalURL: "externalURL" in details ? details.externalURL : undefined,
				frame: details.isMainFrame ? undefined : details.requestingUrl,
			})
			.then(callback, () => callback(false));
	});
	// Chromium asks the person through the request above also when this says no.
	session.setPermissionCheckHandler(
		(page, permission, requestingOrigin, details) => {
			if (harmless.has(permission)) return true;
			if (permission === "clipboard-sanitized-write") return true;
			const feature =
				permission === "media"
					? mediaFeature(details.mediaType)
					: featureOf(permission);
			const origin = URL.parse(
				page?.getURL() || details.embeddingOrigin || requestingOrigin,
			)?.origin;
			if (!feature || !origin) return false;
			// A tedi's use is asked for each time. Until then the page must not
			// learn the names of the person's devices either.
			if (page && tabs.get(page)?.tediUses) return false;
			return (
				siteAccessOf(session).get(origin, feature) === true &&
				(process.platform !== "darwin" ||
					(feature !== "camera" && feature !== "microphone") ||
					systemPreferences.getMediaAccessStatus(feature) === "granted")
			);
		},
	);
}

/**
 * What the sites in one tab ask of the person. Questions stand in the toolbar,
 * which neither the page nor a tedi can reach, so only the person answers.
 */
export function siteRequests(page: Electron.WebContents, host: Host) {
	const access = siteAccessOf(page.session);
	/** Questions wait here for their turn; one shows at a time. */
	let turns: Promise<unknown> = Promise.resolve();
	let waiting = 0;
	/** Counts pages, so a question of an earlier page is never asked. */
	let pages = 0;
	let loadFailed = false;
	let question: (Row & { words: Words; drop: () => void }) | null = null;
	let note: Row | null = null;
	let shownAt = 0;
	let gestureAt = 0;
	/** The person clicked or typed in the page, so they are using it. */
	let personAt = 0;
	let paused = false;
	/** One question at a time about other apps. */
	let external = false;
	/** Tabs the page asked for since the person last answered. */
	let popups: string[] = [];
	/** The check below runs; its own request comes first and asks nobody. */
	let locating = false;
	let ownRequest = false;
	/** What the page got while the person used it, and may still be using. */
	const inUse = new Set<SiteFeature>();
	let useNote: Row | null = null;

	/** Answers belong to the site in the address field, also for its frames. */
	const site = () => {
		if (loadFailed) return null;
		const url = URL.parse(page.getURL().replace(/^blob:/, ""));
		return url && /^https?:$/.test(url.protocol) ? url : null;
	};
	const siteName = () => site()?.host || "This page";

	function render() {
		const row = question ?? note;
		const link = (action: string) =>
			JSON.stringify(`${LINK}?id=${row?.id}&do=${action}`);
		const button = (id: string, one: Row["yes"]) => `{
			const button = document.querySelector("#ask-site-${id}");
			button.hidden = ${!one};
			button.href = ${link(id)};
			button.textContent = ${JSON.stringify(one?.label ?? "")};
			button.title = ${JSON.stringify(one?.title ?? "")};
		}`;
		host.update(`{
			document.querySelector("#ask-site").hidden = ${!row};
			const text = document.querySelector("#ask-site-text");
			text.textContent = text.title = ${JSON.stringify(row?.text ?? "")};
			${button("no", row?.no)}
			${button("yes", row?.yes)}
			const close = document.querySelector("#ask-site-close");
			close.hidden = ${!row?.close};
			close.href = ${link("close")};
		}`);
		host.onRow();
	}
	function renderSite() {
		const url = site();
		const listed = (answer: boolean) =>
			siteFeatures
				.filter((one) => url && access.get(url.origin, one) === answer)
				.map((one) => labels[one].toLowerCase());
		const allowed = listed(true);
		const blocked = listed(false);
		const title = [
			"Site permissions",
			allowed.length ? `allowed: ${allowed.join(", ")}` : "",
			blocked.length ? `blocked: ${blocked.join(", ")}` : "",
		]
			.filter(Boolean)
			.join(" · ");
		host.update(`{
			const site = document.querySelector("#site");
			site.hidden = ${!url};
			site.title = site.ariaLabel = ${JSON.stringify(title)};
			site.classList.toggle("answered", ${allowed.length + blocked.length > 0});
			document.querySelector("#lock").hidden = ${url?.protocol !== "https:"};
			document.querySelector("#globe").hidden = ${url?.protocol !== "http:"};
		}`);
	}
	function setNote(
		text: string,
		next?: { label: string; run: () => void },
		seconds?: number,
	) {
		const one: Row = {
			id: randomUUID(),
			text,
			no: next && {
				label: next.label,
				run: () => {
					clearNote();
					next.run();
				},
			},
			close: clearNote,
		};
		note = one;
		render();
		if (seconds)
			setTimeout(() => {
				if (note === one) clearNote();
			}, seconds * 1000);
		return one;
	}
	function clearNote() {
		if (!note) return;
		note = null;
		if (!page.isDestroyed()) render();
	}
	const openOutside = (url: string) =>
		void shell.openExternal(url).catch(() => {});
	const inSystemBrowser = (url: string) => ({
		label: "Open in system browser",
		run: () => openOutside(url),
	});
	const systemSettings = (pane: string) => ({
		label: "Open System Settings",
		run: () => openOutside(MAC_SETTINGS + pane),
	});

	/** A tedi stops at once and goes on only when everything is answered. */
	async function withPerson<T>(work: () => Promise<T>) {
		waiting++;
		if (host.tedi() !== null) {
			paused = true;
			personAt = 0;
			host.pauseTedi();
		}
		try {
			return await work();
		} finally {
			waiting--;
			if (!waiting && !page.isDestroyed()) {
				// Someone who used the page meanwhile keeps it.
				const resume = paused && !personAt;
				paused = false;
				host.onRow();
				if (resume) host.resumeTedi();
			}
		}
	}
	/** Null when the page has gone, undefined when there was nothing to ask. */
	function ask(words: Words): Promise<boolean | null | undefined> {
		const from = pages;
		const turn = turns.then(async () => {
			if (from !== pages || page.isDestroyed()) return null;
			const asked = words();
			if (!asked) return;
			const answer = Promise.withResolvers<boolean | null>();
			question = {
				id: randomUUID(),
				text: asked.text,
				words,
				yes: { ...asked.yes, run: () => answer.resolve(true) },
				no: { ...asked.no, run: () => answer.resolve(false) },
				drop: () => answer.resolve(null),
			};
			shownAt = Date.now();
			// What it said is old news once this is answered.
			note = null;
			render();
			const result = await answer.promise;
			question = null;
			if (!page.isDestroyed()) render();
			return from === pages ? result : null;
		});
		turns = turn;
		return turn;
	}

	function answer(
		origin: string,
		features: readonly SiteFeature[],
		allowed: boolean | undefined,
	) {
		if (!access.set(origin, features, allowed))
			setNote(
				"Tedix could not save this answer, so it lasts until Tedix quits.",
			);
	}
	/** Says so when a location was allowed and still never comes. */
	async function checkLocation() {
		if (locationWorks || locating) return;
		locating = ownRequest = true;
		const from = pages;
		const code = await page
			.executeJavaScriptInIsolatedWorld(102, [
				{
					code: `new Promise((resolve) => navigator.geolocation.getCurrentPosition(() => resolve(0), (error) => resolve(error.code), { timeout: ${LOCATION_MS}, maximumAge: Infinity }))`,
				},
			])
			.catch(() => null);
		if (from === pages) locating = ownRequest = false;
		locationWorks ||= code === 0;
		if (!code || from !== pages || page.isDestroyed()) return;
		if (process.platform !== "darwin")
			return setNote(
				`${siteName()} may know your location, but this ${computer} could not find it.`,
			);
		setNote(
			"macOS has not given Tedix your location. Turn on Location Services for Tedix, then try again.",
			systemSettings("LocationServices"),
		);
	}
	/** The site may; now macOS has to let Tedix. */
	async function grant(features: SiteFeature[], forPerson: boolean) {
		const from = pages;
		const blocked = await blockedByMac(features);
		if (from !== pages || page.isDestroyed()) return false;
		if (blocked.length) {
			setNote(
				`macOS does not let Tedix use your ${blocked.join(" and ")}. Turn it on in System Settings, then try again.`,
				systemSettings(blocked[0] === "camera" ? "Camera" : "Microphone"),
			);
			return false;
		}
		if (forPerson)
			for (const one of features) if (one !== "clipboard") inUse.add(one);
		if (features.includes("location")) void checkLocation();
		return true;
	}
	/**
	 * Whether the page lets a frame, such as one from another site, use its camera or
	 * microphone. Chromium refuses the frame anyway, but only after this app has
	 * answered, so the person would be asked for nothing. When in doubt, ask.
	 */
	async function frameMay(address: string, features: SiteFeature[]) {
		const origin = URL.parse(address)?.origin;
		const frames = page.mainFrame.frames;
		// Of a frame in a frame, the page only knows the outer one.
		const direct = frames.some((frame) => frame.origin === origin);
		const names = JSON.stringify(features);
		const code = `(() => {
			const roots = [document], frames = [];
			for (const root of roots)
				for (const node of root.querySelectorAll("*")) {
					if (node.shadowRoot) roots.push(node.shadowRoot);
					if (node instanceof HTMLIFrameElement) frames.push(node);
				}
			return frames.length < ${frames.length} || frames.some((frame) =>
				${names}.every((name) => frame.featurePolicy.allowsFeature(name${direct ? `, ${JSON.stringify(origin)}` : ""})));
		})()`;
		return Promise.race([
			page.executeJavaScriptInIsolatedWorld(102, [{ code }]).catch(() => true),
			new Promise((resolve) => setTimeout(resolve, 2000, true)),
		]);
	}
	async function decide(features: SiteFeature[], frame?: string) {
		const from = pages;
		const url = site();
		if (!url || !features.length) {
			setNote("This page has no web address, so it cannot ask for access.");
			return false;
		}
		const { origin, host: name } = url;
		if (frame !== undefined) {
			if (!(await frameMay(frame, features)) || from !== pages) return false;
		}
		const having = (answer: boolean | undefined) =>
			features.filter((one) => access.get(origin, one) === answer);
		if (having(false).length) {
			setNote(`You blocked ${name} from ${uses(having(false), true)}.`, {
				label: "Change",
				run: showMenu,
			});
			return false;
		}
		if (ownRequest && features[0] === "location") {
			ownRequest = false;
			return having(true).length > 0;
		}
		// What the person allowed for themselves is not allowed for a tedi's use.
		const again = host.tedi() !== null;
		if (!again && !having(undefined).length) return grant(features, true);
		return withPerson(async () => {
			let asked: SiteFeature[] = [];
			const allowed = await ask(() => {
				// An earlier question can have settled this one.
				asked = again ? features : having(undefined);
				if (!asked.length || having(false).length) return null;
				return {
					text: `${name} wants to ${uses(asked)}`,
					no: {
						label: "Block",
						title: "Block, and remember it for this site",
					},
					yes: {
						label: "Allow",
						title: "Allow, and remember it for this site",
					},
				};
			});
			if (allowed === null || from !== pages || page.isDestroyed())
				return false;
			if (allowed !== undefined) answer(origin, asked, allowed);
			// Allow was clicked in the toolbar. Chromium checks focus again before
			// delivering the pending clipboard read to the page.
			if (allowed && asked.includes("clipboard")) page.focus();
			return !having(false).length && grant(features, !again);
		});
	}
	/** Every time: what the other app is told differs from link to link. */
	async function openApp(url: string) {
		if (external) return false;
		const name = app.getApplicationNameForProtocol(url);
		if (!name) {
			setNote(
				`No app on this ${computer} opens “${new URL(url).protocol}” links.`,
			);
			return false;
		}
		external = true;
		const text = `${siteName()} wants to open ${name}`;
		return withPerson(() =>
			ask(() => ({
				text,
				no: { label: "Cancel" },
				yes: { label: "Open", title: url.slice(0, 300) },
			})),
		)
			.then((allowed) => allowed === true)
			.finally(() => (external = false));
	}
	/** Nobody clicked for this tab, so a page cannot flood the person with them. */
	async function askForTab(url: string) {
		popups.push(url);
		if (popups.length > 1) {
			if (question) question.text = question.words()?.text ?? question.text;
			render();
			return;
		}
		const name = siteName();
		await withPerson(async () => {
			const allowed = await ask(() => ({
				text:
					popups.length === 1
						? `${name} wants to open a new tab: ${URL.parse(url)?.host || "an empty page"}`
						: `${name} wants to open ${popups.length} new tabs`,
				no: { label: "Block" },
				yes: { label: "Open" },
			}));
			const urls = popups;
			popups = [];
			if (allowed)
				for (const one of urls) host.openTab?.({ url: one }, one !== urls[0]);
		});
	}
	const submission = (url: string, body: Electron.PostBody): Submission => ({
		url,
		type: body.boundary
			? `${body.contentType}; boundary=${body.boundary}`
			: body.contentType,
		body: body.data.every((part) => part.type === "rawData")
			? Buffer.concat(body.data.map((part) => part.bytes)).toString()
			: undefined,
	});
	function newTab({
		url,
		postBody,
	}: Electron.HandlerDetails): Electron.WindowOpenHandlerResponse {
		const openTab = host.openTab;
		if (!openTab) {
			setNote(
				"This tab keeps its session here, so it blocks new tabs. Open the link in your own tab if you need it.",
			);
			return { action: "deny" };
		}
		if (opensAnotherApp(url)) {
			void openApp(url).then((allowed) => {
				if (allowed) openOutside(url);
			});
			return { action: "deny" };
		}
		const { protocol, origin } = URL.parse(url) ?? {};
		const own = protocol === "blob:" && origin === site()?.origin;
		if (url && url !== "about:blank" && !own && !host.canOpen(url)) {
			refusedLink(url);
			return { action: "deny" };
		}
		const tedi = host.tedi();
		if (postBody && tedi !== null && !host.maySend(submission(url, postBody))) {
			const to = URL.parse(url)?.host;
			setNote(
				`This page wanted to send a form to ${to} in a new tab, which was not sent. Take control to send it yourself.`,
			);
			host.tellTedi(
				`The page wanted to send a form to ${to} in a new tab, so it was not sent. To send it, use confirm on the button that sends it, or ask for human control.`,
			);
			return { action: "deny" };
		}
		if (Date.now() - gestureAt > GESTURE_MS) {
			void askForTab(url);
			return { action: "deny" };
		}
		gestureAt = 0;
		return {
			action: "allow",
			outlivesOpener: true,
			overrideBrowserWindowOptions: { webPreferences: host.webPreferences },
			createWindow(options) {
				// Electron's types leave out the page that Chromium already made.
				const { webContents } = options as {
					webContents?: Electron.WebContents;
				};
				const opened = openTab(
					webContents ? { webContents } : { url },
					tedi !== null,
				);
				if (tedi !== null) {
					setNote(
						`This page opened a new tab, which ${tedi} cannot use unless you share it.`,
					);
					host.tellTedi(
						"The page opened a new tab that only the person can use. Ask them to share it if you need it.",
					);
				}
				return opened;
			},
		};
	}
	function refusedLink(url: string) {
		const target = URL.parse(url);
		const web = target && /^https?:$/.test(target.protocol);
		setNote(
			target?.protocol === "http:"
				? `${target.host} is not encrypted, so Tedix did not open it.`
				: `Tedix tabs open web pages only, so this link was not opened: ${url.slice(0, 80)}`,
			web ? inSystemBrowser(target.href) : undefined,
		);
	}
	function showMenu() {
		const url = site();
		if (!url) return;
		const { origin } = url;
		const change = (
			features: readonly SiteFeature[],
			allowed: boolean | undefined,
		) => {
			if (features.every((one) => access.get(origin, one) === allowed)) return;
			answer(origin, features, allowed);
			if (site()?.origin === origin)
				setNote("Reload the page to use the new permissions.", {
					label: "Reload",
					run: () => page.reload(),
				});
		};
		Menu.buildFromTemplate([
			{ label: url.host, enabled: false },
			...siteFeatures.map((one): Electron.MenuItemConstructorOptions => ({
				label: labels[one],
				submenu: (
					[
						["Ask", undefined],
						["Allow", true],
						["Block", false],
					] as const
				).map(([label, allowed]) => ({
					label,
					type: "radio",
					checked: access.get(origin, one) === allowed,
					click: () => change([one], allowed),
				})),
			})),
			{ type: "separator" },
			{
				label: "Forget the answers for this site",
				enabled: siteFeatures.some(
					(one) => access.get(origin, one) !== undefined,
				),
				click: () => change(siteFeatures, undefined),
			},
		]).popup({ window: host.window() });
	}
	page.setWindowOpenHandler(newTab);
	page.on("input-event", (_event, { type }) => {
		if (!/^(mouseDown|keyDown|rawKeyDown|gestureTap|touchStart)$/.test(type))
			return;
		gestureAt = Date.now();
		if (host.tedi() === null) personAt = Date.now();
	});
	page.ipc.handle("browser-permission-askable", (event, name: unknown) => {
		const feature = featureOf(String(name));
		const url = site();
		return Boolean(
			feature &&
			url &&
			event.senderFrame === page.mainFrame &&
			access.get(url.origin, feature) !== false,
		);
	});
	page.ipc.on("browser-clipboard-read-failed", (event) => {
		const url = site();
		if (
			event.senderFrame === page.mainFrame &&
			url &&
			host.tedi() === null &&
			access.get(url.origin, "clipboard") === true
		)
			setNote(
				`${url.host} has clipboard permission, but the browser could not read the clipboard. Click back into the page and try again.`,
			);
	});
	function resetPage(failed: boolean) {
		pages++;
		loadFailed = failed;
		inUse.clear();
		locating = ownRequest = false;
		note = null;
		question?.drop();
		question = null;
		render();
		renderSite();
	}
	page.on("did-navigate", () => resetPage(false));
	page.on("did-fail-load", (_event, code, _description, _url, main) => {
		if (main && code !== -3) resetPage(true);
	});
	const unsubscribe = access.subscribe(renderSite);
	page.once("destroyed", () => {
		unsubscribe();
		question?.drop();
	});

	const requests = {
		/** A question waits for the person, so a tedi may not go on. */
		get asking() {
			return waiting > 0;
		},
		height(width: number) {
			if (!question && !note) return 0;
			return width < 480 ? NARROW_ROW_HEIGHT : ROW_HEIGHT;
		},
		/** The tedi acts, which can open a tab like a person's click. */
		tediActs() {
			gestureAt = Date.now();
		},
		get tediUses() {
			return host.tedi() !== null;
		},
		/** A tedi got or lost control. Says what the page may still be using. */
		controlChanged() {
			const tedi = host.tedi();
			if (tedi === null) {
				if (note && note === useNote) clearNote();
				return;
			}
			const used = siteFeatures.filter((one) => inUse.has(one));
			if (!used.length) return;
			useNote = setNote(
				`${siteName()} may still have your ${new Intl.ListFormat("en").format(used)} while ${tedi} uses this tab.`,
				{ label: "Reload to stop", run: () => page.reload() },
			);
		},
		renderSite,
		/** Explains a link that the tab does not follow. */
		refusedLink,
		note: setNote,
		/** Takes a click in the row or on the site button. */
		handle(url: URL) {
			if (url.origin + url.pathname !== LINK) return false;
			const id = url.searchParams.get("id");
			if (!id) {
				host.update('document.querySelector("#site").blur()');
				showMenu();
				return true;
			}
			const row = question ?? note;
			if (row?.id !== id) return true;
			if (row === question && Date.now() - shownAt < SETTLE_MS) return true;
			switch (url.searchParams.get("do")) {
				case "yes":
					row.yes?.run();
					break;
				case "no":
					row.no?.run();
					break;
				case "close":
					row.close?.();
			}
			return true;
		},
		/** Answers a request that reached the session. */
		async decide(
			permission: string,
			details: {
				mediaTypes?: string[];
				externalURL?: string;
				/** The address of the frame that asks, if it is not the page. */
				frame?: string;
			},
		) {
			const tedi = host.tedi();
			if (permission === "openExternal") {
				if (!host.openTab) {
					setNote(
						"This tab cannot open another app. Open the link yourself in your own tab.",
					);
					return false;
				}
				if (!details.externalURL || !opensAnotherApp(details.externalURL))
					return false;
				return openApp(details.externalURL);
			}
			if (permission === "media")
				return decide(
					siteFeatures.filter((one) =>
						details.mediaTypes?.some((type) => mediaFeature(type) === one),
					),
					details.frame,
				);
			const feature = featureOf(permission);
			if (feature) return decide([feature]);
			if (harmless.has(permission)) return true;
			if (permission === "clipboard-sanitized-write") {
				if (tedi === null) return true;
				setNote(
					`The page tried to copy something. Your clipboard stays as it is while ${tedi} uses this tab.`,
				);
				return false;
			}
			if (permission === "pointerLock") {
				if (tedi !== null) {
					setNote(
						`The page tried to hide your pointer. It cannot while ${tedi} uses this tab.`,
					);
					return false;
				}
				setNote("Press Esc to show your pointer.", undefined, 5);
				return true;
			}
			const address = page.getURL();
			setNote(
				`${siteName()} can’t ${unavailable[permission] ?? `use “${permission}” in a Tedix tab`}.`,
				/^https?:/.test(address) ? inSystemBrowser(address) : undefined,
			);
			return false;
		},
	};
	tabs.set(page, requests);
	return requests;
}
export type SiteRequests = ReturnType<typeof siteRequests>;
