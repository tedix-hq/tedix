import type { BrowserAction } from "@tedix/api-contract/schemas/machine-tool-inputs";
import type { BrowserWindow } from "electron";
import {
	chromeStyles,
	icons,
	ROW_HEIGHT,
	TOOLBAR_HEIGHT,
} from "./browser-chrome";
import { confirmRow, tabConfirm } from "./browser-confirm";
import { controlPage } from "./browser-control";
import { downloadRow, tabDownloads } from "./browser-downloads";
import { tabRecorder } from "./browser-recording";
import { siteButton, siteRequests, siteRow } from "./browser-site-requests";
import {
	createBrowserSurface,
	guardBrowserNavigation,
	pagePreferences,
	personBrowserUrl,
	pickBrowserFiles,
	secureBrowserUrl,
} from "./browser-surface";
import { isTedixSignInHost } from "./navigation";
import type { WorkspaceFiles } from "./workspace-files";
import { emulatePage, pageInMini } from "./page-emulation";

/** In Tedix a tedi could approve its own requests as the person. */
export const TEDIX_PAGE_REFUSED =
	"Tedix pages cannot be opened in a browser tab for a tedi, because a tedi could approve its own requests there.";

const toolbar = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>${chromeStyles}</style>
<header>
<a class="icon" href="https://controls.invalid/back" aria-label="Back" title="Go back while in control">${icons.back}</a>
<div class="address shown">${siteButton}<div class="host"><span id="host"></span></div></div>
<a class="action recording" id="recording" href="https://controls.invalid/stop-recording" title="This tab is being recorded. Click to stop." hidden>● Stop</a>
<a class="icon floating wide" href="https://controls.invalid/size" aria-label="Resize" title="Resize">${icons.resize}</a>
<a class="icon floating" href="https://controls.invalid/min" aria-label="Minimize" title="Minimize">${icons.minimize}</a>
<a class="icon" href="https://controls.invalid/close" aria-label="Close" title="Close">${icons.close}</a>
</header>
<div class="row on" id="share">
<span class="banner-icon">${icons.bot}</span>
<span class="banner-text" role="status"></span>
<a class="action" id="control" href="https://controls.invalid/control">Take control</a>
<a class="action mini-only" href="https://controls.invalid/close" title="Close this tab">Stop</a>
</div>
${confirmRow}
${downloadRow}
${siteRow}`;

export async function openBrowserWindow(
	parent: BrowserWindow,
	url: string,
	onClose: () => void,
	/** Keeps the person's sign-ins between tabs, or forgets them with the tab. */
	partition: string,
	/** The Files of the chat's workspace, once that chat was open here. */
	chatFiles: () => WorkspaceFiles | null,
	/** Opens a tab for the person in the same profile; the Tedi has no part in it. */
	openTab: Parameters<typeof siteRequests>[1]["openTab"],
) {
	const origin = new URL(url).origin;
	const surface = createBrowserSurface(parent, partition, onClose);
	const { chrome, page, close, place } = surface;
	function layoutToolbar() {
		surface.setToolbarHeight(
			(width) =>
				(surface.mini ? 0 : TOOLBAR_HEIGHT) +
				ROW_HEIGHT * (downloads.shown ? 2 : 1) +
				confirm.height +
				requests.height(width),
		);
	}
	surface.setOnMini(layoutToolbar);
	surface.setPageFit(pageInMini(emulatePage(page)));
	/** The tab belongs to the chat it was seen in, and hides outside of it. */
	let inChat = false;
	/** A tab that has its place in a chat does not jump in front of the rest. */
	const bringForward = () => {
		// A question must not take the typing away from the person.
		if (!inChat) surface.show(!requests.asking && !confirm.waiting);
	};
	const timer = setTimeout(close, 30 * 60_000);
	surface.onClosed(() => clearTimeout(timer));
	surface.onClosed(() => confirm.cancel());
	let refusedTedix = false;
	guardBrowserNavigation(
		page,
		(value) => {
			const next = secureBrowserUrl(value);
			if (next && isTedixSignInHost(next.hostname)) {
				refusedTedix ||= !control.human;
				return false;
			}
			return Boolean(next && control.allows(next));
		},
		(value) => {
			const next = secureBrowserUrl(value);
			if (!next) return requests.refusedLink(value);
			requests.note(
				isTedixSignInHost(next.hostname)
					? "A Tedi cannot open Tedix pages, because it could approve its own requests there."
					: `The Tedi may use only ${origin}, so ${next.host} was not opened. Take control to open it.`,
			);
			downloads.leaveNotice(
				`The page tried to open ${next.host}, which is outside the approved site.`,
			);
		},
	);
	const recorder = tabRecorder(page, () => {
		if (!surface.closed) render();
	});
	const downloads = tabDownloads(page, {
		update(code) {
			if (!surface.closed) void chrome.executeJavaScript(code).catch(() => {});
		},
		onRow() {
			if (!surface.closed) layoutToolbar();
		},
		tedi: () =>
			control.human ? null : { name: "The Tedi", origin, files: chatFiles() },
	});
	const confirm = tabConfirm({
		update(code) {
			if (!surface.closed) void chrome.executeJavaScript(code).catch(() => {});
		},
		onRow() {
			if (!surface.closed) layoutToolbar();
		},
		bringForward,
		who: () => ({ name: "the Tedi", site: new URL(origin).host }),
	});
	const requests = siteRequests(page, {
		update(code) {
			if (!surface.closed) void chrome.executeJavaScript(code).catch(() => {});
		},
		onRow() {
			if (surface.closed) return;
			layoutToolbar();
			render();
		},
		window: surface.host,
		tedi: () => (control.human ? null : "the Tedi"),
		pauseTedi() {
			if (!control.human) control.transfer();
		},
		resumeTedi() {
			if (control.human) control.transfer();
		},
		tellTedi: downloads.leaveNotice,
		maySend: (sent) => control.maySend(sent),
		canOpen: (value) => Boolean(personBrowserUrl(value)),
		openTab,
		webPreferences: pagePreferences(true),
	});
	const control = controlPage(page, origin, {
		confirm,
		onAct: requests.tediActs,
		asking: () => requests.asking,
		recorder,
		downloads,
		cursor: surface.cursor,
		passkeys: surface.passkeys,
		drawnWidth: () => surface.pageBounds().width,
		drawn: surface.drawn,
		onTransfer() {
			render();
			requests.controlChanged();
			if (!control.human) return;
			bringForward();
			if (!requests.asking) page.focus();
		},
		onClose() {
			close();
			return "Closed";
		},
		pickFiles(multiple) {
			bringForward();
			return pickBrowserFiles(
				surface,
				`The Tedi using this tab asks for a file. ${origin} receives what you pick.`,
				multiple,
			);
		},
	});
	layoutToolbar();
	function render() {
		requests.renderSite();
		const { human } = control;
		const host = URL.parse(page.getURL())?.host || new URL(origin).host;
		const text = requests.asking
			? "The Tedi is paused until you answer the site"
			: control.atPassword
				? "The Tedi is paused at a password field, which only you can use. Sign in, then hand back."
				: human
					? "You have control · the Tedi is paused"
					: "The Tedi is using this tab";
		void chrome
			.executeJavaScript(
				`document.querySelector("#host").textContent=${JSON.stringify(host)};
				document.querySelector(".banner-text").textContent=${JSON.stringify(text)};
				document.querySelector("#share").classList.toggle("human",${human});
				document.querySelector("#control").textContent="${!human ? "Take control" : control.onSite() ? "Hand back" : "Return to site first"}";
				document.querySelector("#control").hidden=${requests.asking};
				document.querySelector("#recording").hidden=${!recorder.current}`,
			)
			.catch(close);
	}
	chrome.on("will-navigate", (event, destination) => {
		event.preventDefault();
		const url = URL.parse(destination);
		if (
			url &&
			(downloads.handle(url) || confirm.handle(url) || requests.handle(url))
		)
			return;
		switch (destination) {
			case "https://controls.invalid/back":
				if (control.human && page.navigationHistory.canGoBack())
					page.navigationHistory.goBack();
				break;
			case "https://controls.invalid/control":
				control.transfer();
				break;
			case "https://controls.invalid/stop-recording":
				void recorder.stop();
				break;
			case "https://controls.invalid/size":
				surface.toggleMaximize();
				break;
			case "https://controls.invalid/min":
				surface.minimize();
				break;
			case "https://controls.invalid/close":
				close();
				break;
		}
	});
	try {
		await chrome.loadURL(
			"data:text/html;charset=utf-8," + encodeURIComponent(toolbar),
		);
		page.on("did-navigate", render);
		render();
		surface.show();
		// A page can ask for a passkey as soon as it loads.
		if (!(await surface.passkeys.ready())) throw Error();
		await page.loadURL(url).catch((error) => {
			if (!refusedTedix) throw error;
		});
	} catch {
		close();
		throw Error("Could not load approved site");
	}
	if (refusedTedix) {
		close();
		return TEDIX_PAGE_REFUSED;
	}
	return {
		close,
		/** Null means a window of its own, until the tab's chat was on screen. */
		place(slot: Electron.Rectangle | null, mini = false, ownChat = false) {
			if (surface.closed) return;
			inChat ||= ownChat;
			if (!slot && inChat) {
				surface.hide();
				return;
			}
			place(slot, mini);
			if (inChat) surface.show();
		},
		origin,
		setWorkspace: downloads.setWorkspace,
		get paused() {
			return control.human;
		},
		get recording() {
			return Boolean(recorder.current);
		},
		async run(action: BrowserAction, largePicture?: boolean) {
			// A page's own script or a click can lead to Tedix after the tab opened.
			const looks =
				action.action === "snapshot" || action.action === "take_picture";
			if (looks && refusedTedix && !control.human) {
				refusedTedix = false;
				return TEDIX_PAGE_REFUSED;
			}
			return control.run(action, largePicture);
		},
	};
}
