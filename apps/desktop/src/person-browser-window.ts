import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import {
	type BrowserWindow,
	clipboard,
	ClipboardItem,
	dialog,
	Menu,
	nativeImage,
	shell,
} from "electron";
import { machineImageData } from "@tedix/api-contract/schemas/machine-tool-calls";
import type { BrowserChat } from "@tedix/api-contract/schemas/machine-tool-inputs";
import {
	ASK_ANSWERS,
	type AskAnswer,
	type AskFile,
} from "@tedix/api-contract/utils/browser-ask";
import { captureAnnotation, drawAnnotation } from "./browser-annotation";
import { askFromPage } from "./browser-ask";
import {
	chromeStyles,
	icons,
	loadFailure,
	NARROW_WIDTH,
	ROW_HEIGHT,
	statusHeight,
	TOOLBAR_HEIGHT,
} from "./browser-chrome";
import { confirmRow, tabConfirm } from "./browser-confirm";
import { rememberable } from "./browser-permissions";
import { isolatedDesktop } from "./channel";
import { browserPermissions } from "./desktop-browser-permissions";
import { controlPage } from "./browser-control";
import { downloadRow, tabDownloads } from "./browser-downloads";
import { pageIcon } from "./browser-icon";
import { encodeBrowserPicture } from "./browser-native";
import { renderBrowserStart } from "./browser-start";
import { bookmarks, type RecentAddresses } from "./browser-recents";
import {
	canImportSignIns,
	DEFAULT_TAB_PARTITION,
	openSignInWindow,
	signInLabel,
	signIns,
} from "./sign-in-window";
import { tabRecorder } from "./browser-recording";
import {
	localCertificateUrl,
	tabQuestions,
	tabQuestionScreen,
} from "./browser-tab-questions";
import { tabShortcut } from "./browser-tab-shortcuts";
import { siteAccessOf } from "./browser-site-access";
import { siteButton, siteRequests, siteRow } from "./browser-site-requests";
import {
	createBrowserSurface,
	guardBrowserNavigation,
	isLocalHost,
	pagePreferences,
	personBrowserUrl,
	pickBrowserFiles,
	secureBrowserUrl,
} from "./browser-surface";
import { isTedixSignInHost } from "./navigation";
import { missingForTedis } from "./tedi-reach";
import { computer } from "./computer";
import {
	type Device,
	devices,
	emulatePage,
	pageInMini,
} from "./page-emulation";
import type { WorkspaceFiles } from "./workspace-files";

const controls = "https://controls.invalid";
const siteOf = (origin = "") => URL.parse(origin)?.host ?? "this site";
/** A share ends after this long without use, as an idle agent tab does. */
const SHARE_IDLE_MS = 30 * 60_000;
const zoomLevels = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
const PASSKEY =
	"Saved passkeys don’t work here. Sign in another way, or use your system browser.";
/** Which cookies and answers a tab uses, and what its toolbar calls it. */
export type BrowserProfile = {
	name: "Default" | "Private";
	partition: string;
};
export const defaultProfile: BrowserProfile = {
	name: "Default",
	partition: DEFAULT_TAB_PARTITION,
};
/** How a tab starts that a page opened. */
export type OpenedTab = {
	from: { webContents: Electron.WebContents } | { url: string };
	/** The tab that opened it stands in its own window, so this one does too. */
	floating: boolean;
};
/** The start page shows this many; the address field suggests from all. */
const START_RECENTS = 6;
const toolbar = ({ name }: BrowserProfile) => `<!doctype html>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action ${controls}">
<style>${chromeStyles}</style>
<header>
<form action="${controls}/back"><button class="icon" id="back" aria-label="Back" title="Back" disabled>${icons.back}</button></form>
<form class="wide" action="${controls}/forward"><button class="icon" id="forward" aria-label="Forward" title="Forward" disabled>${icons.forward}</button></form>
<form action="${controls}/reload"><button class="icon" id="reload" aria-label="Reload" title="Reload" disabled><span class="again">${icons.reload}</span><span class="halt">${icons.stop}</span></button></form>
<form class="address" id="navigation" action="${controls}/navigate">
${siteButton}
<input id="address" name="url" aria-label="Address" placeholder="Search or enter address" autocomplete="off" spellcheck="false"${name === "Default" ? ' list="recent"' : ""}>
<datalist id="recent"></datalist>
<div class="host" aria-hidden="true"><strong id="certificate-warning" title="You continued past a certificate warning for this site" hidden>Not trusted</strong><span id="host"></span></div>
<span class="pill" id="zoom" role="status" hidden></span>
${name === "Default" ? `<a class="icon" id="bookmark" role="button" href="${controls}/bookmark" hidden>${icons.star}</a>` : ""}
<a class="icon" id="external" href="${controls}/external" aria-label="Open in system browser" title="Open in system browser" hidden>${icons.external}</a>
</form>
${name === "Default" ? "" : `<span class="pill wide">${name}</span>`}
<a class="action recording" id="recording" href="${controls}/stop-recording" title="This tab is being recorded. Click to stop." hidden>● Stop</a>
<a class="icon wide docked-only" href="${controls}/float" aria-label="Open in separate window" title="Open in separate window">${icons.float}</a>
<a class="icon" id="ask" href="${controls}/ask" aria-label="Ask in the chat" title="Ask in the chat about this page" hidden>${icons.ask}</a>
<form class="wide" action="${controls}/annotate"><button class="icon" id="annotate" aria-label="Annotate" title="Annotate screenshot" disabled>${icons.edit}</button></form>
<form class="wide" action="${controls}/screenshot"><button class="icon" id="screenshot" aria-label="Screenshot" title="Copy screenshot to clipboard (Shift-click to record)" disabled>${icons.camera}</button></form>
<a class="icon" href="${controls}/menu" aria-label="Browser menu" title="Browser menu">${icons.more}</a>
<a class="icon floating" href="${controls}/dock" aria-label="Dock in side panel" title="Dock in side panel">${icons.dock}</a>
<a class="icon floating" href="${controls}/close" aria-label="Close browser" title="Close browser">${icons.close}</a>
<div id="progress" aria-hidden="true"></div>
</header>
<div class="row" id="share" hidden>
<span class="banner-icon">${icons.bot}</span>
<a class="action" id="offer" href="${controls}/share"><span></span></a>
<span class="banner-text" id="share-text" role="status" hidden></span>
<a class="action" id="control" href="${controls}/control" hidden></a>
<a class="action" id="stop" href="${controls}/stop" hidden>Stop</a>
</div>
${confirmRow}
<div class="row" id="pick" hidden>
<span class="banner-text" role="status">Click what you want to ask about</span>
<a class="action" href="${controls}/end-pick" title="Cancel (Esc)">Cancel</a>
</div>
${downloadRow}
${siteRow}
<div class="row" id="device" hidden>
<a class="pick" id="device-name" href="${controls}/device" title="Choose a device size"><span></span>${icons.chevron}</a>
<span id="device-size"></span>
<a class="icon" href="${controls}/rotate" aria-label="Rotate" title="Rotate">${icons.rotate}</a>
<a class="icon" href="${controls}/end-device" aria-label="Hide device toolbar" title="Hide device toolbar">${icons.close}</a>
</div>
<div class="row" id="find" hidden>
<form class="address" id="search" action="${controls}/find">
<input id="query" name="query" aria-label="Find on page" placeholder="Find on page" autocomplete="off">
</form>
<span id="count" aria-live="polite"></span>
<a class="icon" href="${controls}/find-previous" aria-label="Previous match" title="Previous match">${icons.up}</a>
<a class="icon" href="${controls}/find-next" aria-label="Next match" title="Next match">${icons.down}</a>
<a class="icon" href="${controls}/end-find" aria-label="Close find" title="Close find">${icons.close}</a>
</div>
<div id="status" role="status" hidden></div>
<main id="annotation" aria-label="Annotate screenshot" hidden>
<div class="row">
<button id="annotation-undo" disabled>Undo</button>
<a class="action" id="annotation-cancel" href="${controls}/end-annotation">Cancel</a>
<a class="action primary" id="annotation-add" href="${controls}/attach-annotation">Add to chat</a>
</div>
<div id="annotation-paper"></div>
</main>
${tabQuestionScreen}
<main id="page">
<div class="screen" id="start">
<span class="media">${icons.globeLarge}</span>
<h1>New tab</h1>
<p>Enter a web address above and press Enter.</p>
${name === "Private" ? "<p>This private tab forgets everything when you close it.</p>" : ""}
${name === "Default" && canImportSignIns ? `<a class="action" href="${controls}/sign-ins">${signInLabel()}</a>` : ""}
${name === "Default" ? '<ul class="recents" id="bookmarks" hidden></ul>' : ""}
<ul class="recents" id="recents" hidden></ul>
</div>
<div class="error" id="error" role="alert" hidden>
${icons.unreachable}
<h1>This site can\u2019t be reached</h1>
<p><b id="error-host"></b>: <span id="error-reason"></span>.</p>
<code id="error-code"></code>
<div class="foot">
<details><summary class="action">Details</summary><ul><li>Check your connection</li><li>Check that the development server is running</li><li>Check the proxy and the firewall</li></ul></details>
<a class="action primary" href="${controls}/retry">Try again</a>
</div>
</div>
</main>`;

function addressUrl(input: string) {
	const text = input.trim();
	// Accept bare hostnames, including a port, and validate explicit schemes.
	const hostWithPort = /^(?:localhost|[^/:?#]+\.[^/:?#]+):\d+(?:[/?#]|$)/i.test(
		text,
	);
	const hasScheme = /^[a-z][a-z\d+.-]*:/i.test(text);
	if (!text) return null;
	if (hasScheme && !hostWithPort) return personBrowserUrl(text);
	// A dev server on this Mac seldom has a certificate.
	return (
		personBrowserUrl(`http://${text}`) ?? secureBrowserUrl(`https://${text}`)
	);
}

export function openPersonBrowser(
	parent: BrowserWindow,
	profile: BrowserProfile,
	onClose: () => void,
	onDockChange: () => void,
	/** The tedi needs the person here; bring this docked tab forward. */
	onHandoff: () => void,
	/** Asks the OS page which chat is open. */
	readOpenChat: () => Promise<BrowserChat | null>,
	readPerson: () => Promise<string | undefined>,
	/** Puts files into the message the person is writing beside this tab. */
	addToChat: (files: AskFile[]) => Promise<AskAnswer>,
	/** The Files of a chat's workspace. */
	filesOf: (chat: string) => WorkspaceFiles | null,
	/** The addresses opened in this tab's profile; a private tab has none. */
	recents: RecentAddresses | null,
	/** Opens a tab of the same profile for a page that asks for one. */
	openTab: NonNullable<Parameters<typeof siteRequests>[1]["openTab"]>,
	tabs: (action: "new" | "next" | "previous" | number) => void,
	opened?: OpenedTab,
) {
	/** Only the Default profile keeps lists and remembers shared sites. */
	const privateTab = profile.name !== "Default";
	const adopted =
		opened && "webContents" in opened.from
			? opened.from.webContents
			: undefined;
	const surface = createBrowserSurface(
		parent,
		profile.partition,
		onClose,
		true,
		adopted,
	);
	const { chrome, page, close, place } = surface;
	let floating = false;
	let ready = false;
	let focusAddress = !opened;
	let focusTab = false;
	let fullscreen = false;
	let finding = false;
	let status = "";
	let navigation = 0;
	let annotation: { ready: boolean; adding: boolean } | null = null;
	let findRequest: number | undefined;
	let lastQuery = "";
	/** The page that did not load, until another one starts. */
	let failure: { url: string; description: string } | null = null;
	let zoomTimer: ReturnType<typeof setTimeout> | undefined;
	/** What a page that another tab opened did before the toolbar was there. */
	const early: string[] = [];
	const updateChrome = (code: string) => {
		if (!ready) return void early.push(code);
		void chrome.executeJavaScript(code).catch(() => {});
	};
	const questions = tabQuestions(page, chrome, {
		update: updateChrome,
		changed() {
			if (surface.closed) return;
			if (questions.waiting) {
				leaveFullscreen();
				if (page.isFocused()) chrome.focus();
			}
			renderPage();
		},
		human: () => !share || share.control.human,
		refused(message) {
			showStatus(message);
			downloads.leaveNotice(message);
		},
	});
	surface.onClosed(questions.cancel);

	/** The chat open beside this tab, which it can be shared with. */
	let chat: BrowserChat | null = null;
	let promptedChat: string | undefined;
	let shareEndedAt = 0;
	let unsharedInputAt = 0;
	let sharing: "unavailable" | "ready" = "unavailable";
	let share: {
		id: string;
		chat: BrowserChat;
		permission?: { id: string; person: string };
		origin: string;
		control: ReturnType<typeof controlPage>;
		messageAt: number;
		timer: ReturnType<typeof setTimeout>;
	} | null = null;
	let asking = false;
	page.on("input-event", (_event, { type }) => {
		if (
			!share &&
			/^(mouseDown|keyDown|rawKeyDown|gestureTap|touchStart)$/.test(type)
		)
			unsharedInputAt = Date.now();
	});
	/** For the person's own recordings and those of the tedi it is shared with. */
	const recorder = tabRecorder(page, (saved) => {
		if (surface.closed) return;
		updateChrome(
			`document.querySelector("#recording").hidden = ${!recorder.current};`,
		);
		if (saved)
			showStatus(`Saved in Downloads: ${saved.path.split("/").at(-1)}`);
		else if (saved === null) showStatus("No recording was saved.");
	});
	async function toggleRecording() {
		if (recorder.current) return void recorder.stop();
		const why = await recorder.start();
		if (typeof why === "string" && !surface.closed)
			showStatus(`This page could not be recorded: ${why}`);
	}
	const downloads = tabDownloads(page, {
		update(code) {
			if (!surface.closed) updateChrome(code);
		},
		onRow() {
			if (!surface.closed) layoutToolbar();
		},
		tedi: () =>
			share && !share.control.human
				? {
						name: share.chat.tedi.name,
						origin: share.origin,
						files: filesOf(share.chat.chat),
					}
				: null,
	});
	const confirm = tabConfirm({
		update(code) {
			if (!surface.closed) updateChrome(code);
		},
		onRow() {
			if (!surface.closed) layoutToolbar();
		},
		bringForward: () => bringForward(),
		who: () => ({
			name: share?.chat.tedi.name ?? "the Tedi",
			site: siteOf(share?.origin),
		}),
	});
	const requests = siteRequests(page, {
		update(code) {
			if (!surface.closed) updateChrome(code);
		},
		onRow() {
			if (!surface.closed) renderShare();
		},
		window: surface.host,
		tedi: () => (share && !share.control.human ? share.chat.tedi.name : null),
		pauseTedi() {
			takeControl();
			if (floating) surface.show();
			else onHandoff();
		},
		resumeTedi() {
			if (share?.control.human) share.control.transfer();
		},
		tellTedi: downloads.leaveNotice,
		canOpen: (value) => Boolean(personBrowserUrl(value)),
		openTab,
		webPreferences: pagePreferences(true),
	});
	const unsubscribe = browserPermissions.onRemove((id) => {
		if (share?.permission?.id === id)
			endShare("Permission removed. This tab is no longer shared.");
	});
	surface.onClosed(unsubscribe);
	let shareRow = false;
	const ask = askFromPage(page, {
		pageBounds: surface.pageBounds,
		addToChat,
		showStatus,
		onPicking(picking) {
			if (surface.closed) return;
			updateChrome(`document.querySelector("#pick").hidden = ${!picking};`);
			layoutToolbar();
			renderCaptureTools();
		},
	});
	surface.onClosed(ask.stop);
	const icon = pageIcon(page);
	/** The address the person asked for, until its page has loaded. */
	let asked: string | null = null;
	const emulation = emulatePage(page);
	const fitMini = pageInMini(emulation);
	let device: Device | null = null;
	/**
	 * The site a tedi may be given. In Tedix it could approve its own requests,
	 * and what runs on this Mac is the person's alone.
	 */
	function siteOrigin() {
		const url = secureBrowserUrl(page.getURL());
		return url &&
			!isTedixSignInHost(url.hostname) &&
			!localCertificateUrl(url.href) &&
			!isLocalHost(url.hostname)
			? url.origin
			: undefined;
	}

	function layoutToolbar() {
		const { mini } = surface;
		surface.setToolbarHeight(
			(width) =>
				requests.height(width) +
				(mini ? 0 : TOOLBAR_HEIGHT) +
				(shareRow ? ROW_HEIGHT : 0) +
				confirm.height +
				(downloads.shown ? ROW_HEIGHT : 0) +
				(device && !mini ? ROW_HEIGHT : 0) +
				(finding && !mini ? ROW_HEIGHT : 0) +
				(ask.picking ? ROW_HEIGHT : 0) +
				(status ? statusHeight(status, width) : 0),
		);
	}
	surface.setOnMini(() => {
		if (surface.mini) closeAnnotation();
		renderShare();
	});
	/** DevTools and device sizes are the person's, so a shared tab has neither. */
	const personOnly = () => !share && !asking;
	function setDevice(next: Device | null) {
		device = next;
		updateChrome(`document.querySelector("#device").hidden = ${!device};
			document.body.classList.toggle("device", ${Boolean(device)});
			document.querySelector("#device-name span").textContent = ${JSON.stringify(device?.name ?? "")};`);
		layoutToolbar();
	}
	surface.setPageFit((area, mini) => {
		if (!device) return fitMini(area, mini);
		const margin = 8;
		const scale = Math.max(
			0.05,
			Math.min(
				1,
				(area.width - 2 * margin) / device.width,
				(area.height - 2 * margin) / device.height,
			),
		);
		emulation.setSize(device, scale);
		updateChrome(
			`document.querySelector("#device-size").textContent = "${device.width} × ${device.height} · ${Math.round(scale * 100)}%";`,
		);
		const width = Math.round(device.width * scale);
		return {
			x: Math.round((area.width - width) / 2),
			y: area.y + margin,
			width,
			height: Math.round(device.height * scale),
		};
	});
	function showDevices() {
		const items = (kind: Device["kind"]) =>
			devices
				.filter((item) => item.kind === kind)
				.map((item) => ({
					label: `${item.name} (${item.width} × ${item.height})`,
					type: "radio" as const,
					checked: item.name === device?.name,
					click: () => {
						if (personOnly()) setDevice(item);
					},
				}));
		Menu.buildFromTemplate([
			...items("Phone"),
			{ type: "separator" },
			...items("Tablet"),
		]).popup({ window: surface.host() });
	}
	function toggleDevTools() {
		if (!personOnly()) return;
		if (page.isDevToolsOpened()) page.closeDevTools();
		else page.openDevTools({ mode: "detach" });
	}
	// However DevTools came to open, a shared tab does not keep it.
	page.on("devtools-opened", () => {
		if (share) page.closeDevTools();
	});
	function renderShare() {
		if (surface.closed) return;
		renderCaptureTools();
		// The mini player has no room for an offer, only for a tedi at work.
		shareRow = Boolean(share || (chat && siteOrigin() && !surface.mini));
		layoutToolbar();
		const human = share?.control.human ?? false;
		const text = share
			? requests.asking
				? `${share.chat.tedi.name} is paused until you answer the site`
				: share.control.atPassword
					? "Only you can use this field. When you’re done, leave the field and ask in chat to continue."
					: human
						? `You have control · Ask ${share.chat.tedi.name} in chat to continue`
						: `${share.chat.tedi.name} is using ${share.origin}`
			: "";
		const label = !human
			? "Take control"
			: share?.control.onSite()
				? "Hand back"
				: "Return to site first";
		updateChrome(`{
			const show = (id, on, text) => {
				const element = document.querySelector(id);
				element.hidden = !on;
				if (text !== undefined) element.textContent = element.title = text;
			};
			show("#share", ${shareRow});
			const row = document.querySelector("#share").classList;
			row.toggle("on", ${Boolean(share)});
			row.toggle("human", ${human});
			const offer = ${JSON.stringify(chat && !share ? `Share tab with ${chat.tedi.name}` : "")};
			show("#offer", ${!share});
			document.querySelector("#offer span").textContent = document.querySelector("#offer").title = offer;
			show("#share-text", ${Boolean(share)}, ${JSON.stringify(text)});
			show("#control", ${Boolean(share) && !requests.asking}, ${JSON.stringify(label)});
			show("#stop", ${Boolean(share)});
		}`);
	}
	function shareIdleTimer(name: string) {
		return setTimeout(
			() => endShare(`${name}'s access ended after 30 minutes without use.`),
			SHARE_IDLE_MS,
		);
	}
	function endShare(message = "") {
		if (!share) return;
		shareEndedAt = Math.max(Date.now(), share.messageAt);
		clearTimeout(share.timer);
		share.control.end();
		share = null;
		if (surface.closed) return;
		renderShare();
		renderPage();
		showStatus(message);
	}
	surface.onClosed(() => endShare());
	function leaveChat() {
		closeAnnotation();
		endShare(
			`${share?.chat.tedi.name} can no longer use this tab: you left its chat.`,
		);
	}
	function bringForward() {
		// A question must not take the typing away from the person.
		if (floating) surface.show(!confirm.waiting);
		else onHandoff();
	}
	/** Pauses the tedi before the person moves the page. */
	function takeControl() {
		if (!share) unsharedInputAt = Date.now();
		if (share && !share.control.human) share.control.transfer();
		return !share || share.control.human;
	}
	/** Whether the chat this tab offered is still the one on screen. */
	async function stillOpen(offered: BrowserChat) {
		const now = await readOpenChat();
		if (surface.closed) return false;
		if (
			now?.chat === offered.chat &&
			now.organization === offered.organization &&
			now.tedi.id === offered.tedi.id
		)
			return true;
		showStatus("That chat is no longer open, so nothing was shared.");
		return false;
	}
	/** Explain when a share cannot be remembered. */
	async function mayRemember(offered: BrowserChat, origin: string) {
		if (!offered.workspaceId)
			return {
				why: "Tedix cannot identify this workspace, so this share is for one time only.",
			};
		if (privateTab)
			return {
				why: "A private tab remembers nothing, so Tedix asks each time.",
			};
		if (!rememberable(origin))
			return {
				why: "This looks like a bank, payment, mail or password site, so Tedix asks each time you share it and cannot remember it.",
			};
		const person = await readPerson();
		if (!person)
			return {
				why: "Tedix cannot tell which account is signed in, so it cannot remember this choice.",
			};
		return {
			person,
			why: browserPermissions.dropReadingOnly(person, offered, origin)
				? "Your earlier Always allow covered reading and scrolling only, so Tedix removed it and asks again."
				: "",
		};
	}
	async function mayShare(
		offered: BrowserChat,
		origin: string,
		request?: AbortSignal,
		browserMessageAt = 0,
	) {
		if (!(await stillOpen(offered))) return false;
		const { person, why } = await mayRemember(offered, origin);
		const saved = person && browserPermissions.find(person, offered, origin);
		if (request?.aborted || siteOrigin() !== origin) return false;
		if (person && saved && (!request || browserMessageAt > shareEndedAt))
			return { id: saved, person, automatic: Boolean(request) };
		// Listing tabs must not interrupt a tedi that can open its own signed-in tab.
		if (
			request &&
			((isolatedDesktop && offered.workspaceId) ||
				!offered.sharedOnly ||
				promptedChat === offered.chat)
		)
			return false;
		promptedChat = offered.chat;
		const { name } = offered.tedi;
		const answer = await dialog.showMessageBox(surface.host(), {
			type: "question",
			message: `Let “${name}” use this tab on ${origin}?`,
			...(request ? { signal: request } : {}),
			detail: offered.sharedOnly
				? `${name} can read and use this site, including sending, buying or deleting when you ask in chat. No access to other tabs, passwords, files or commands.

Access ends after 30 minutes without use. Stop or switch chats to end it.${person ? "\n\nRemember skips this question when you ask this tedi to use the visible tab or click Share tab for this site in this workspace." : ""}${why ? "\n\n" + why : ""}${device || page.isDevToolsOpened() ? "\n\nSharing closes DevTools and the device toolbar." : ""}`
				: `${name} can read, click and type on this site as you, and record the tab. When you ask in chat, it can send, buy, delete, give access or download a file.

It cannot leave this site or read passwords. Access ends after 30 minutes without use, or when you choose Stop or switch chats.${person ? "\n\nRemember skips this question when you ask this tedi to use the visible tab or click Share tab for this site in this workspace." : ""}${why ? "\n\n" + why : ""}${device || page.isDevToolsOpened() ? "\n\nSharing closes DevTools and the device toolbar." : ""}`,
			buttons: [
				"Cancel",
				"Allow once",
				...(person ? ["Remember for this workspace"] : []),
			],
			defaultId: 0,
			cancelId: 0,
		});
		if (
			surface.closed ||
			!(await stillOpen(offered)) ||
			siteOrigin() !== origin
		)
			return false;
		if (answer.response === 1) return true;
		if (
			answer.response !== 2 ||
			!person ||
			person !== (await readPerson()) ||
			siteOrigin() !== origin
		)
			return false;
		return {
			id: browserPermissions.save(person, offered, origin),
			person,
			automatic: false,
		};
	}
	async function offerTab(request?: AbortSignal, browserMessageAt = 0) {
		const offered = chat;
		const origin = siteOrigin();
		if (!offered || !origin || share || asking || annotation) return;
		// A tedi that asked for the tab got through to this computer already.
		const missing = request ? null : missingForTedis();
		if (missing)
			return showStatus(
				`${offered.tedi.name} can’t reach this ${computer} yet. ${missing}`,
			);
		if (requests.asking)
			return showStatus(
				"Answer the site’s question first, then share the tab.",
			);
		asking = true;
		const allowed = await mayShare(offered, origin, request, browserMessageAt)
			.catch(() => {
				showStatus(
					"Couldn’t read or save browser permissions. Nothing was shared.",
				);
				return false as const;
			})
			.finally(() => {
				asking = false;
			});
		if (
			!allowed ||
			surface.closed ||
			request?.aborted ||
			chat?.chat !== offered.chat
		)
			return;
		if (
			typeof allowed === "object" &&
			browserPermissions.find(allowed.person, offered, origin) !== allowed.id
		)
			return;
		if (requests.asking || questions.waiting)
			return showStatus(
				"Answer the site’s question first, then share the tab.",
			);
		if (siteOrigin() !== origin) {
			showStatus("The page moved to another site. Share it again.");
			return;
		}
		const automatic = typeof allowed === "object" && allowed.automatic;
		if (
			automatic &&
			(!surface.visible || surface.mini || !surface.host().isFocused())
		)
			return;
		ask.stop();
		// This also stops DevTools that is still opening.
		page.closeDevTools();
		if (page.isDevToolsOpened()) {
			showStatus("Close DevTools, then share this tab again.");
			return;
		}
		setDevice(null);
		const { name } = offered.tedi;
		const control = controlPage(page, origin, {
			shared: true,
			startWithPersonAt: automatic ? unsharedInputAt : undefined,
			onTransfer() {
				renderShare();
				requests.controlChanged();
			},
			onClose() {
				endShare(`${name} is done with this tab.`);
				return "Your access ended. The person's tab stays open.";
			},
			pickFiles(multiple) {
				bringForward();
				return pickBrowserFiles(
					surface,
					`${name} asks for a file. ${origin} receives what you pick.`,
					multiple,
				);
			},
			onInput: takeControl,
			onAct: requests.tediActs,
			asking: () => requests.asking || questions.waiting,
			recorder,
			downloads,
			confirm,
			cursor: surface.cursor,
			passkeys: surface.passkeys,
			drawnWidth: () => surface.pageBounds().width,
			drawn: surface.drawn,
		});
		share = {
			id: randomUUID(),
			chat: offered,
			permission: typeof allowed === "object" ? allowed : undefined,
			origin,
			control,
			messageAt: browserMessageAt,
			timer: shareIdleTimer(name),
		};
		promptedChat = offered.chat;
		showStatus("");
		renderShare();
		requests.controlChanged();
	}

	function showStatus(message: string) {
		status = message;
		layoutToolbar();
		updateChrome(`document.querySelector("#status").hidden = ${!status};
			document.querySelector("#status").textContent = document.querySelector("#status").title = ${JSON.stringify(status)};`);
	}
	surface.passkeys.setOnAsk((waiting) => {
		if (surface.closed) return;
		if (waiting && !surface.passkeys.refused) showStatus(PASSKEY);
		else if (status === PASSKEY) showStatus("");
	});
	function setFind(open: boolean) {
		if (open) chrome.focus();
		finding = open;
		lastQuery = "";
		findRequest = undefined;
		if (!open) page.stopFindInPage("clearSelection");
		updateChrome(`document.querySelector("#find").hidden = ${!open};
			document.querySelector("#count").textContent = "";
			if (${open}) document.querySelector("#query").select();`);
		showStatus("");
	}
	/** The start page or the error page stands where the web page would. */
	function renderPage() {
		if (surface.closed) return;
		// A page may write into a tab it opened before that has an address.
		const empty =
			!adopted && !failure && !page.getURL() && !page.isLoadingMainFrame();
		// A shared page stays drawn, so its tedi can still look at it.
		const broken = Boolean(failure) && !share;
		const editing = Boolean(annotation?.ready);
		const questioning = questions.waiting;
		surface.setPageShown(!questioning && !empty && !broken && !editing);
		const url = failure ? URL.parse(failure.url) : null;
		updateChrome(`{
			document.querySelector("#annotation").hidden = ${questioning || !editing};
			document.querySelector("#page").hidden = ${questioning || editing || (!empty && !broken)};
			document.querySelector("#start").hidden = ${!empty};
			document.querySelector("#error").hidden = ${!broken};
			document.querySelector("#error-host").textContent = ${JSON.stringify(url?.host ?? "")};
			document.querySelector("#error-reason").textContent = ${JSON.stringify(failure ? loadFailure(failure.description) : "")};
			document.querySelector("#error-code").textContent = ${JSON.stringify(failure?.description ?? "")};
		}`);
	}
	function exitPageFullscreen() {
		if (!page.isDestroyed())
			void page
				.executeJavaScriptInIsolatedWorld(102, [
					{
						code: "document.fullscreenElement && document.exitFullscreen()",
					},
				])
				.catch(() => {});
	}
	function leaveFullscreen() {
		if (!fullscreen) return;
		surface.setFullscreen((fullscreen = false));
		exitPageFullscreen();
	}
	page.on("enter-html-full-screen", () => {
		if (
			!surface.visible ||
			questions.waiting ||
			(share && !share.control.human)
		) {
			exitPageFullscreen();
			return;
		}
		surface.setFullscreen((fullscreen = true));
	});
	page.on("leave-html-full-screen", () => {
		// Give Chromium its fullscreen state change before resizing our views.
		fullscreen = false;
		setImmediate(() => {
			if (!fullscreen) surface.setFullscreen(false);
		});
	});
	function canCapture() {
		return (
			ready &&
			!surface.closed &&
			surface.visible &&
			!surface.mini &&
			personOnly() &&
			!annotation &&
			!ask.picking &&
			!failure &&
			!page.isLoadingMainFrame() &&
			Boolean(personBrowserUrl(page.getURL()))
		);
	}
	function renderCaptureTools() {
		const available = canCapture();
		updateChrome(`for (const id of ["#screenshot", "#annotate"])
			document.querySelector(id).disabled = ${!available};`);
	}
	surface.onShow(renderCaptureTools);
	async function screenshot() {
		if (!canCapture()) return;
		const from = navigation;
		try {
			const picture = await page.capturePage(undefined, { stayHidden: true });
			if (navigation !== from || !canCapture()) return;
			if (picture.isEmpty()) throw new Error("Empty screenshot");
			const png = new Blob([new Uint8Array(picture.toPNG())], {
				type: "image/png",
			});
			await clipboard.write([new ClipboardItem({ "image/png": png })]);
			if (!surface.closed) showStatus("Screenshot copied to clipboard.");
		} catch {
			if (!surface.closed) showStatus("Could not copy a screenshot.");
		}
	}
	function closeAnnotation() {
		if (!annotation) return;
		annotation = null;
		if (surface.closed) return;
		updateChrome(`document.querySelector("#annotation-paper").replaceChildren();
			document.querySelector("#annotation-undo").onclick = null;`);
		renderPage();
		renderCaptureTools();
	}
	async function annotate() {
		if (!canCapture()) return;
		const editor = { ready: false, adding: false };
		annotation = editor;
		renderCaptureTools();
		try {
			const redacted = await captureAnnotation(page);
			if (annotation !== editor || surface.closed) return;
			if (
				!redacted ||
				!(await chrome.executeJavaScript(
					`(${drawAnnotation.toString()})(${JSON.stringify(redacted)})`,
				))
			)
				throw new Error("No redacted screenshot");
			if (annotation !== editor || surface.closed) return;
			editor.ready = true;
			showStatus("");
			renderPage();
			updateChrome('document.querySelector("#annotation-cancel").focus()');
		} catch {
			if (annotation !== editor || surface.closed) return;
			closeAnnotation();
			showStatus(
				"Could not take a redacted screenshot. Try again when the page is still.",
			);
		}
	}
	async function attachAnnotation() {
		const editor = annotation;
		if (!editor?.ready || editor.adding || !surface.visible) return;
		editor.adding = true;
		try {
			const data = await chrome.executeJavaScript(
				'document.querySelector("#annotation-paper canvas").toDataURL()',
			);
			if (annotation !== editor || surface.closed || !surface.visible) return;
			const picture = encodeBrowserPicture(nativeImage.createFromDataURL(data));
			const base64 = picture && machineImageData(picture);
			if (!base64) throw new Error("No annotation image");
			const answer = await addToChat([
				{ name: "Annotated screenshot.jpg", type: "image/jpeg", base64 },
			]);
			if (annotation !== editor || surface.closed) return;
			if (answer === "added") closeAnnotation();
			showStatus(ASK_ANSWERS[answer]);
		} catch {
			if (annotation === editor && !surface.closed)
				showStatus("Could not add the annotated screenshot. Try again.");
		} finally {
			editor.adding = false;
		}
	}
	function renderStar() {
		if (privateTab) return;
		const url = personBrowserUrl(page.getURL());
		const saved = bookmarks.list().some((item) => item.url === url?.href);
		updateChrome(`{
			const star=document.querySelector("#bookmark");
			star.hidden=${!url || Boolean(failure)};
			star.title=star.ariaLabel="${saved ? "Remove bookmark" : "Bookmark this page"}";
			star.setAttribute("aria-pressed","${saved}");
			}`);
	}
	function renderRecents() {
		if (privateTab || !recents) return;
		updateChrome(
			`(${renderBrowserStart.toString()})(${JSON.stringify(recents.list())},${JSON.stringify(bookmarks.list())},${JSON.stringify({ edit: icons.edit, close: icons.close })},"${controls}",${START_RECENTS})`,
		);
	}
	if (!privateTab) {
		const unsubscribe = bookmarks.subscribe(() => {
			if (!ready || surface.closed) return;
			renderStar();
			renderRecents();
		});
		surface.onClosed(unsubscribe);
	}
	/** Only what the person asked for counts, not each link they follow. */
	function openAddress(url: URL) {
		if (!takeControl()) return;
		updateChrome('document.querySelector("#address").blur()');
		asked = url.href;
		questions.navigate(() => void page.loadURL(url.href).catch(() => {}));
	}
	function updateAddress() {
		renderStar();
		const url = personBrowserUrl(failure?.url ?? page.getURL());
		const history = page.navigationHistory;
		updateChrome(`{
			const address = document.querySelector("#address");
			const url = ${JSON.stringify(url?.href ?? "")};
			if (document.activeElement !== address || address.value === address.defaultValue) address.value = url;
			address.defaultValue = address.title = url;
			address.parentElement.classList.toggle("shown", Boolean(url));
			document.querySelector("#host").textContent = ${JSON.stringify(url?.host ?? "")};
			document.querySelector("#certificate-warning").hidden = ${!questions.acceptedCertificate(url)};
			document.querySelector("#back").disabled = ${!history.canGoBack()};
			document.querySelector("#forward").disabled = ${!history.canGoForward()};
			document.querySelector("#reload").disabled = ${!url};
			document.querySelector("#external").hidden = ${!url};
			document.querySelector("#ask").hidden = ${!url || Boolean(failure)};
		}`);
		requests.renderSite();
		renderShare();
		renderPage();
	}
	function renderLoading() {
		const loading = page.isLoadingMainFrame();
		updateChrome(`{
			document.body.classList.toggle("loading", ${loading});
			const reload = document.querySelector("#reload");
			reload.title = reload.ariaLabel = ${JSON.stringify(loading ? "Stop loading" : "Reload")};
			if (${loading}) reload.disabled = false;
		}`);
	}
	/** Says the new zoom for a moment, inside the address field. */
	function showZoom(level: number) {
		clearTimeout(zoomTimer);
		const show = (on: boolean) =>
			updateChrome(`{
				const zoom = document.querySelector("#zoom");
				zoom.hidden = ${!on};
				zoom.textContent = "${Math.round(level * 100)}%";
			}`);
		show(true);
		zoomTimer = setTimeout(() => show(false), 1500);
	}
	surface.onClosed(() => clearTimeout(zoomTimer));
	guardBrowserNavigation(
		page,
		(value) => {
			const url = personBrowserUrl(value);
			return Boolean(
				(url && (!share || share.control.allows(url))) ||
				// A page may show in its new tab what it made itself.
				(adopted && !share && value.startsWith("blob:https://")),
			);
		},
		(value) => {
			const url = personBrowserUrl(value);
			if (!url || !share) return requests.refusedLink(value);
			const { name } = share.chat.tedi;
			requests.note(
				`${name} may use only ${share.origin}, so ${url.host} was not opened. Take control to open it.`,
			);
			downloads.leaveNotice(
				`The page tried to open ${url.host}, which is outside the approved site.`,
			);
		},
	);
	page.on("did-navigate", () => {
		// A load that began before the share can still end on another site.
		if (share && !share.control.onSite()) takeControl();
		updateAddress();
	});
	page.on("did-navigate-in-page", updateAddress);
	page.on("did-navigate", (_event, _url, status) => {
		if (status >= 400) asked = null;
	});
	page.on("did-stop-loading", () => {
		if (asked && !failure && page.getURL()) {
			recents?.add(asked, page.getTitle());
			renderRecents();
			asked = null;
		}
		renderLoading();
		updateAddress();
	});
	page.on("did-fail-load", (_event, code, description, url, main) => {
		if (!main || code === -3) return;
		failure = { url, description };
		asked = null;
		if (share) showStatus("This page could not be loaded.");
		updateAddress();
	});
	page.on("did-start-navigation", (event) => {
		if (!event.isMainFrame) return;
		navigation++;
		closeAnnotation();
		if (event.isSameDocument || !failure) return;
		// Chromium draws its own blank page for a failure.
		if (event.url.startsWith("chrome-error:")) return;
		failure = null;
		updateAddress();
	});
	page.on("did-start-loading", () => {
		showStatus("");
		renderLoading();
		renderPage();
		renderCaptureTools();
	});
	page.on("found-in-page", (_event, result) => {
		if (result.requestId !== findRequest || !result.finalUpdate) return;
		updateChrome(
			`document.querySelector("#count").textContent = "${result.activeMatchOrdinal} / ${result.matches}";`,
		);
	});

	function changeDock() {
		leaveFullscreen();
		floating = !floating;
		if (floating) {
			// Keep the live page, session and share together; only change window ownership.
			surface.setAttached(false);
			place(null);
			surface.show(true);
			if (focusAddress) selectAddress();
		} else {
			surface.hide();
			surface.setAttached(true);
			parent.show();
		}
		onDockChange();
	}
	async function clear(kind: "cookies" | "cache") {
		if (kind === "cookies") {
			const answer = await dialog.showMessageBox(surface.host(), {
				type: "question",
				message: "Clear cookies for this browser profile?",
				detail: `${
					profile.name === "Private"
						? "This clears cookies in this private tab and those it opened."
						: `This clears cookies in all ${profile.name} tabs and may sign you out.`
				} Sites also ask again before they use your camera, microphone, location or clipboard.`,
				buttons: ["Cancel", "Clear cookies"],
				defaultId: 0,
				cancelId: 0,
			});
			if (answer.response !== 1 || surface.closed) return;
			siteAccessOf(page.session).forgetAll();
			await page.session.clearStorageData({ storages: ["cookies"] });
			await page.session.clearAuthCache();
			if (!privateTab) signIns().forget();
		} else {
			await page.session.clearCache();
			emulation.dropMemoryCache();
		}
		if (!surface.closed)
			showStatus(kind === "cookies" ? "Cookies cleared." : "Cache cleared.");
	}
	/** Says why the toolbar offers no sharing. */
	function shareItems(): Electron.MenuItemConstructorOptions[] {
		const url = personBrowserUrl(page.getURL());
		if (!url || share) return [];
		const label = !siteOrigin()
			? `${isLocalHost(url.hostname) ? `Pages on this ${computer}` : "Tedix pages"} cannot be shared with a tedi`
			: sharing === "unavailable"
				? `This ${computer} is unavailable for tab sharing`
				: chat
					? `Share tab with ${chat.tedi.name}`
					: "To share this tab, choose a tedi in the chat beside it.";
		return [
			{ type: "separator" },
			{
				label,
				enabled: Boolean(sharing === "ready" && siteOrigin() && chat),
				click: () => void offerTab().catch(() => {}),
			},
		];
	}
	function goForward() {
		if (page.navigationHistory.canGoForward() && takeControl())
			questions.navigate(() => page.navigationHistory.goForward());
	}
	function goBack() {
		if (page.navigationHistory.canGoBack() && takeControl())
			questions.navigate(() => page.navigationHistory.goBack());
	}
	function reload(hard = false) {
		if (!takeControl()) return;
		const retry = personBrowserUrl(failure?.url ?? "");
		if (retry) {
			questions.navigate(
				() =>
					void page
						.loadURL(
							retry.href,
							hard
								? { extraHeaders: "Cache-Control: no-cache\r\n" }
								: undefined,
						)
						.catch(() => {}),
			);
		} else if (page.getURL()) {
			questions.navigate(() => {
				if (hard) page.reloadIgnoringCache();
				else page.reload();
			});
		}
	}
	function selectAddress() {
		focusAddress = false;
		chrome.focus();
		updateChrome('document.querySelector("#address").select()');
	}
	function setZoom(level: number) {
		if (device) return showStatus("Hide the device toolbar to zoom the page.");
		page.setZoomFactor(level);
		showZoom(level);
	}
	function zoomBy(direction: 1 | -1) {
		const current = page.getZoomFactor();
		const level =
			direction === 1
				? zoomLevels.find((level) => level > current + 0.01)
				: zoomLevels.findLast((level) => level < current - 0.01);
		if (level !== undefined) setZoom(level);
	}
	function requestClose() {
		if (!page.getURL() || failure) close();
		else if (takeControl())
			questions.navigate(() => page.close({ waitForBeforeUnload: true }));
	}
	const printable = () =>
		Boolean(personBrowserUrl(page.getURL())) && !failure && !questions.waiting;
	function print() {
		if (!printable() || !takeControl()) return;
		page.print({}, (ok, why) => {
			if (!ok && why !== "Print job canceled" && !surface.closed)
				showStatus(
					`Could not print this page: ${why || "check your printer settings."}`,
				);
		});
	}
	async function savePDF() {
		if (!printable() || !takeControl()) return;
		const from = navigation;
		try {
			const filename =
				page
					.getTitle()
					.replace(/[\\/:]/g, "-")
					.trim()
					.slice(0, 100) || "Web page";
			const picked = await dialog.showSaveDialog(surface.host(), {
				title: "Save page as PDF",
				defaultPath: `${filename}.pdf`,
				filters: [{ name: "PDF", extensions: ["pdf"] }],
			});
			if (picked.canceled || !picked.filePath || surface.closed) return;
			if (
				from !== navigation ||
				!printable() ||
				(share && !share.control.human)
			)
				return showStatus(
					"The tab changed. Choose Save as PDF again on the page you want.",
				);
			const pdf = await page.printToPDF({ printBackground: true });
			if (surface.closed) return;
			if (from !== navigation)
				return showStatus(
					"The tab changed. Choose Save as PDF again on the page you want.",
				);
			await writeFile(picked.filePath, pdf);
			if (!surface.closed) showStatus("Saved this page as PDF.");
		} catch {
			if (!surface.closed)
				showStatus("Could not save this page as PDF. Try another location.");
		}
	}
	function find(forward: boolean) {
		if (lastQuery)
			findRequest = page.findInPage(lastQuery, { forward, findNext: false });
	}
	function openExternally() {
		const url = personBrowserUrl(failure?.url ?? page.getURL());
		if (url) void shell.openExternal(url.href).catch(() => {});
	}
	function askItems(selection: boolean): Electron.MenuItemConstructorOptions[] {
		return [
			{
				label: "Ask about this page",
				click: () => void ask.about("page"),
			},
			{
				label: "Ask about selection",
				visible: selection,
				click: () => void ask.about("selection"),
			},
			{
				label: "Click an element to ask about",
				click: () => {
					// A tedi's own steps must not move the page meanwhile.
					if (takeControl()) void ask.pick();
				},
			},
		];
	}
	page.on("context-menu", (_event, { selectionText, frame, linkURL }) => {
		if (ask.picking || surface.passkeys.refused) return;
		if (!personBrowserUrl(page.getURL())) return;
		const items = askItems(Boolean(selectionText.trim()));
		const link = personBrowserUrl(linkURL);
		if (link && canCapture()) {
			const from = navigation;
			items.unshift(
				{
					label: "Copy Link Address",
					click: () => {
						if (from !== navigation || !canCapture()) return;
						clipboard.writeText(link.href);
						showStatus("Link copied.");
					},
				},
				{ type: "separator" },
			);
		}
		Menu.buildFromTemplate(items).popup({
			window: surface.host(),
			// macOS then adds its own AutoFill, with the person's saved passwords.
			frame: frame ?? undefined,
		});
	});
	function showMenu() {
		const current = page.getZoomFactor();
		const loaded = Boolean(page.getURL());
		const personTool = {
			enabled: loaded && personOnly(),
			toolTip: share ? "Stop sharing this tab first" : undefined,
		};
		const clearProfile = (kind: "cookies" | "cache") =>
			void clear(kind).catch(() => {
				if (!surface.closed)
					showStatus("Could not clear this browser profile.");
			});
		const narrow = surface.width() < NARROW_WIDTH;
		Menu.buildFromTemplate([
			// The toolbar has no room for it here.
			...(narrow
				? [
						{
							label: "Forward",
							enabled: page.navigationHistory.canGoForward(),
							click: goForward,
						},
						{
							label: "Copy screenshot",
							enabled: canCapture(),
							click: () => void screenshot(),
						},
						{
							label: "Annotate screenshot",
							enabled: canCapture(),
							click: () => void annotate(),
						},
						{ type: "separator" as const },
					]
				: []),
			{
				label: "Find on page",
				enabled: loaded,
				click: () => setFind(true),
			},
			{
				label: "Hard reload",
				enabled: loaded,
				click: () => reload(true),
			},
			{ label: "Print…", enabled: printable(), click: print },
			{
				label: "Save as PDF…",
				enabled: printable(),
				click: () => void savePDF(),
			},
			{
				label: recorder.current ? "Stop recording" : "Record this tab",
				enabled: loaded,
				click: () => void toggleRecording(),
			},
			{
				label: "Open in system browser",
				enabled: loaded,
				click: openExternally,
			},
			{ label: "Toggle DevTools", ...personTool, click: toggleDevTools },
			{
				label: floating ? "Dock in side panel" : "Open in separate window",
				click: changeDock,
			},
			{
				label: device ? "Hide device toolbar" : "Show device toolbar",
				...personTool,
				click: () => {
					if (personOnly()) setDevice(device ? null : devices[0]!);
				},
			},
			{
				label: "Appearance",
				submenu: (["system", "light", "dark"] as const).map((appearance) => ({
					label: { system: "System", light: "Light", dark: "Dark" }[appearance],
					type: "radio",
					checked: emulation.appearance === appearance,
					click: () => emulation.setAppearance(appearance),
				})),
			},
			{
				label: `Zoom (${Math.round(current * 100)}%)`,
				// A device size sets the scale itself.
				enabled: !device,
				submenu: zoomLevels.map((level) => ({
					label: `${Math.round(level * 100)}%`,
					type: "radio",
					checked: Math.abs(level - current) < 0.01,
					click: () => setZoom(level),
				})),
			},
			...shareItems(),
			{ type: "separator" },
			{
				label: `Profile: ${profile.name}${profile.name === "Private" ? "" : " (saved sign-ins)"}`,
				enabled: false,
			},
			...(recents
				? [
						{
							label: "Clear recent addresses",
							enabled: recents.list().length > 0,
							click: () => {
								recents.clear();
								renderRecents();
							},
						},
					]
				: []),
			...(privateTab || !canImportSignIns
				? []
				: [
						{
							label: signInLabel(),
							click: () => openSignInWindow(parent),
						},
						{
							label: "Remove imported sign-ins",
							visible: signIns().imported().length > 0,
							click: () =>
								void signIns()
									.remove()
									.then(() => showStatus("Imported sign-ins removed."))
									.catch(() =>
										showStatus("Could not remove the imported sign-ins."),
									),
						},
					]),
			{ label: "Clear cookies", click: () => clearProfile("cookies") },
			{ label: "Clear cache", click: () => clearProfile("cache") },
		]).popup({ window: surface.host() });
	}

	chrome.on("will-navigate", (event, destination) => {
		event.preventDefault();
		const target = URL.parse(destination);
		if (
			target?.origin !== controls ||
			questions.handle(target) ||
			downloads.handle(target) ||
			confirm.handle(target) ||
			requests.handle(target)
		)
			return;
		switch (target.pathname) {
			case "/navigate": {
				const url = addressUrl(target.searchParams.get("url") ?? "");
				if (!url) {
					showStatus(
						"Enter an HTTPS address, or a local one such as localhost:3000.",
					);
					break;
				}
				openAddress(url);
				break;
			}
			case "/open": {
				const url = personBrowserUrl(target.searchParams.get("url") ?? "");
				if (url) openAddress(url);
				break;
			}
			case "/bookmark": {
				if (privateTab || failure) break;
				const url = personBrowserUrl(page.getURL())?.href;
				if (!url) break;
				if (bookmarks.list().some((item) => item.url === url))
					bookmarks.remove(url);
				else if (!bookmarks.add(url, page.getTitle()))
					showStatus("This address is too long to bookmark.");
				break;
			}
			case "/edit-bookmark": {
				if (privateTab) break;
				const previous = target.searchParams.get("previous");
				const url = addressUrl(target.searchParams.get("url") ?? "");
				if (
					!previous ||
					!bookmarks.list().some((item) => item.url === previous)
				)
					break;
				if (
					!url ||
					!bookmarks.add(
						url.href,
						target.searchParams.get("title") ?? "",
						previous,
					)
				)
					showStatus("Enter a valid HTTPS or local address.");
				else showStatus("");
				break;
			}
			case "/remove-bookmark":
				if (!privateTab) bookmarks.remove(target.searchParams.get("url") ?? "");
				break;
			case "/forget":
				recents?.remove(target.searchParams.get("url") ?? "");
				renderRecents();
				break;
			case "/back":
				goBack();
				break;
			case "/forward":
				goForward();
				break;
			case "/reload":
				if (!takeControl()) break;
				if (page.isLoadingMainFrame()) page.stop();
				else reload();
				break;
			case "/retry": {
				reload();
				break;
			}
			case "/external":
				openExternally();
				break;
			case "/float":
				if (!floating) changeDock();
				break;
			case "/dock":
				if (floating) changeDock();
				break;
			case "/share":
				void offerTab().catch(() => {});
				break;
			case "/control":
				share?.control.transfer();
				if (share?.control.human) page.focus();
				break;
			case "/stop":
				endShare(`${share?.chat.tedi.name} can no longer use this tab.`);
				break;
			case "/stop-recording":
				void recorder.stop();
				break;
			case "/screenshot":
				void screenshot();
				break;
			case "/record-screenshot":
				if (canCapture()) void toggleRecording();
				break;
			case "/annotate":
				void annotate();
				break;
			case "/end-annotation":
				closeAnnotation();
				break;
			case "/attach-annotation":
				void attachAnnotation();
				break;
			case "/device":
				showDevices();
				break;
			case "/rotate":
				if (device && personOnly())
					setDevice({
						...device,
						width: device.height,
						height: device.width,
					});
				break;
			case "/end-device":
				setDevice(null);
				break;
			case "/ask":
				if (ask.picking) ask.stop();
				else
					Menu.buildFromTemplate(askItems(true)).popup({
						window: surface.host(),
					});
				break;
			case "/end-pick":
				ask.stop();
				break;
			case "/sign-ins":
				if (!privateTab) openSignInWindow(parent);
				break;
			case "/menu":
				showMenu();
				break;
			case "/close":
				requestClose();
				break;
			case "/find": {
				const query = target.searchParams.get("query") ?? "";
				if (query) {
					findRequest = page.findInPage(query, {
						findNext: query !== lastQuery,
					});
					lastQuery = query;
				}
				break;
			}
			case "/find-previous":
				find(false);
				break;
			case "/find-next":
				find(true);
				break;
			case "/end-find":
				setFind(false);
				break;
		}
	});
	const commands = {
		close: requestClose,
		address: selectAddress,
		reload: () => reload(),
		hardReload: () => reload(true),
		back: goBack,
		forward: goForward,
		find: () => setFind(true),
		zoomIn: () => zoomBy(1),
		zoomOut: () => zoomBy(-1),
		zoomReset: () => setZoom(1),
		print,
	};
	const escape = () => {
		if (questions.waiting) questions.cancel();
		else if (fullscreen) leaveFullscreen();
		else if (annotation) closeAnnotation();
		else if (finding) {
			setFind(false);
			page.focus();
		} else return false;
		return true;
	};
	for (const contents of [page, chrome])
		contents.prependListener(
			"before-input-event",
			(event: Electron.Event, input: Electron.Input) => {
				if (!surface.visible) return;
				if (input.key === "Escape") {
					// Chromium can consume the key down for its own fullscreen UI.
					if ((input.type === "keyDown" || fullscreen) && escape())
						event.preventDefault();
					return;
				}
				if (input.type !== "keyDown") return;
				const command = tabShortcut(input);
				if (command === undefined) return;
				event.preventDefault();
				if (input.isAutoRepeat && command !== "zoomIn" && command !== "zoomOut")
					return;
				if (
					typeof command === "number" ||
					command === "new" ||
					command === "next" ||
					command === "previous"
				)
					tabs(command);
				else commands[command]();
			},
		);
	void chrome
		.loadURL(
			`data:text/html;charset=utf-8,${encodeURIComponent(toolbar(profile))}`,
		)
		.then(() => {
			ready = true;
			updateChrome(early.map((code) => `{${code}\n}`).join("\n"));
			updateAddress();
			renderLoading();
			renderRecents();
			if (opened?.floating) changeDock();
			if (opened && "url" in opened.from && opened.from.url)
				void page.loadURL(opened.from.url).catch(() => {});
			// A picked suggestion opens at once; typed text waits for Enter.
			updateChrome(`document.querySelector("#address").addEventListener("input", (event) => {
				if (event.inputType === "insertReplacementText") event.target.form.requestSubmit();
			});
			// The first click selects the whole address, unless it dragged over a part.
			document.querySelector("#address").addEventListener("pointerdown", ({ target }) => {
				if (document.activeElement === target) return;
				getSelection().removeAllRanges();
				target.addEventListener("click", () => {
					if (target.selectionStart === target.selectionEnd) target.select();
				}, { once: true });
			});
			document.querySelector("#screenshot").addEventListener("click", (event) => {
				if (!event.isTrusted || !event.shiftKey) return;
				event.preventDefault();
				location.href = "${controls}/record-screenshot";
			});`);
		}, close);

	return {
		close,
		requestClose,
		focus(address = false) {
			focusAddress ||= address;
			if (!surface.visible) {
				focusTab = true;
				return;
			}
			surface.host().focus();
			surface.show(true);
			if (focusAddress) selectAddress();
		},
		/** The page's own contents, for the page that opened it. */
		page,
		/** The person signed out, or opened a chat without a tedi to share with. */
		leaveChat,
		connectionFailed() {
			endShare(
				"Sharing stopped. Tedix couldn’t connect to this organization. Check your Tedix sign-in and browser permissions, then share again.",
			);
		},
		setWorkspace: downloads.setWorkspace,
		/** Names the open chat. Opening another one ends a running share. */
		setChat(next: BrowserChat | null, availability: typeof sharing) {
			sharing = availability;
			if (!ready || JSON.stringify(next) === JSON.stringify(chat)) return;
			if (
				next?.chat !== chat?.chat ||
				next?.organization !== chat?.organization
			)
				closeAnnotation();
			chat = next;
			if (share && next && next.chat !== share.chat.chat) leaveChat();
			renderShare();
		},
		async requestShare(
			key: string,
			organization: string,
			tedi: string,
			signal: AbortSignal,
			browserMessageAt = 0,
		) {
			if (
				chat?.chat !== key ||
				chat.organization !== organization ||
				chat.tedi.id !== tedi ||
				(!chat.sharedOnly && !browserMessageAt) ||
				!surface.visible ||
				surface.mini ||
				!surface.host().isFocused() ||
				signal.aborted
			)
				return;
			await offerTab(signal, browserMessageAt);
		},
		/** The tab as its tedi reaches it; null while it is shared with nobody. */
		get share() {
			if (!share) return null;
			const { id, origin, control } = share;
			return {
				id,
				origin,
				chat: share.chat.chat,
				organization: share.chat.organization,
				tedi: share.chat.tedi.id,
				paused: control.human,
				async run(...args: Parameters<typeof control.run>) {
					const [action, , browserMessageAt = 0] = args;
					if (share?.id !== id) return "This tab is no longer shared.";
					const permission = share.permission;
					if (permission) {
						const offered = share.chat;
						if (
							!(await stillOpen(offered)) ||
							(await readPerson()) !== permission.person ||
							siteOrigin() !== origin ||
							browserPermissions.find(permission.person, offered, origin) !==
								permission.id
						) {
							if (share?.id === id)
								endShare("Share this tab again to allow access.");
							return "Access ended. Ask the person to share again.";
						}
						if (share?.id !== id) return "This tab is no longer shared.";
					}
					clearTimeout(share.timer);
					share.timer = shareIdleTimer(share.chat.tedi.name);
					share.messageAt = Math.max(share.messageAt, browserMessageAt);
					const result = await control.run(...args);
					if (
						control.human &&
						(action.action === "handoff" || control.atPassword)
					)
						bringForward();
					return result;
				},
			};
		},
		get floating() {
			return floating;
		},
		float() {
			if (ready && !floating) changeDock();
		},
		metadata() {
			return {
				title: page.getTitle().trim().slice(0, 160),
				origin: personBrowserUrl(page.getURL())?.origin ?? "",
				loading: page.isLoadingMainFrame(),
				recording: Boolean(recorder.current),
				icon: icon.current,
			};
		},
		place(slot: Electron.Rectangle | null, mini = false) {
			if (!ready || floating || surface.closed) return;
			if (!slot) {
				leaveFullscreen();
				surface.hide();
				return;
			}
			place(slot, mini);
			if (surface.shown) return;
			// Another tab can have opened an address meanwhile.
			renderRecents();
			if (focusAddress || focusTab) {
				focusTab = false;
				surface.show(true);
				if (focusAddress) selectAddress();
			} else {
				surface.show();
			}
		},
	};
}
