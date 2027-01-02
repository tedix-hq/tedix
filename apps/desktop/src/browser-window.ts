import { randomUUID } from "node:crypto";
import type { BrowserAction } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { type BrowserWindow, session } from "electron";
import {
	chromeStyles,
	icons,
	ROW_HEIGHT,
	statusHeight,
	TOOLBAR_HEIGHT,
} from "./browser-chrome";
import { confirmRow, tabConfirm } from "./browser-confirm";
import { controlPage } from "./browser-control";
import { downloadRow, tabDownloads } from "./browser-downloads";
import {
	browserNetworkRefusal,
	PRIVATE_BROWSER_REFUSED,
	startPublicBrowserProxy,
} from "./browser-public-network";
import { tabRecorder } from "./browser-recording";
import { siteButton, siteRequests, siteRow } from "./browser-site-requests";
import { tabSignInCookies } from "./browser-tab-sign-ins";
import {
	createBrowserSurface,
	guardBrowserNavigation,
	pickBrowserFiles,
	secureBrowserUrl,
} from "./browser-surface";
import { DEFAULT_TAB_PARTITION } from "./sign-in-window";
import type { WorkspaceFiles } from "./workspace-files";
import { emulatePage, pageInMini } from "./page-emulation";

const IDLE_MS = 30 * 60_000;
const IDLE =
	"The Tedi paused after 30 minutes without use. Choose Continue to let it use the tab again.";

const toolbar = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>${chromeStyles}
#share{height:auto;min-height:${ROW_HEIGHT}px}
#share .banner-text{white-space:normal;overflow-wrap:anywhere;line-height:16px;padding:4px 0}
#share-actions{display:flex;gap:4px;justify-content:flex-end}
@media(max-width:420px){
  #share{flex-wrap:wrap}
  #share-actions{width:100%;padding-bottom:4px}
}
#sign-in{height:auto;min-height:${ROW_HEIGHT}px}
#saved{flex:0 1 auto;min-width:0}
#saved span{overflow:hidden;text-overflow:ellipsis}
</style>
<header>
<a class="icon" href="https://controls.invalid/back" aria-label="Back" title="Go back while in control">${icons.back}</a>
<div class="address shown">${siteButton}<div class="host"><span id="host"></span></div></div>
<a class="action recording" id="recording" href="https://controls.invalid/stop-recording" title="This tab is being recorded. Click to stop." hidden>● Stop</a>
</header>
<div class="row on" id="share">
<span class="banner-icon">${icons.bot}</span>
<span class="banner-text" role="status"></span>
<div id="share-actions">
<a class="action" id="control" href="https://controls.invalid/control">Take control</a>
<a class="action primary" id="continue" href="https://controls.invalid/continue" hidden>Continue</a>
<a class="action" href="https://controls.invalid/close" title="End the Tedi’s access and close this tab">Stop</a>
</div>
</div>
<div class="row" id="sign-in" hidden>
<a class="action" id="saved" href="https://controls.invalid/saved"><span></span></a>
<a class="action" href="https://controls.invalid/sign-in">Sign in here</a>
</div>
${confirmRow}
${downloadRow}
${siteRow}`;

export async function openBrowserWindow(
	parent: BrowserWindow,
	url: string,
	onClose: () => void,
	name: string,
	chatIsOpen: () => Promise<boolean>,
	/** The Files of the verified chat's own workspace. */
	chatFiles: () => WorkspaceFiles | null,
	/** The Default profile proxy must be ready before this tab is created. */
	signedIn = false,
) {
	const { origin, host: site } = new URL(url);
	const surface = createBrowserSurface(
		parent,
		signedIn ? DEFAULT_TAB_PARTITION : randomUUID(),
		onClose,
	);
	const { chrome, page, close, place } = surface;
	const address = () => URL.parse(page.getURL());
	const currentOrigin = () =>
		signedIn ? (address()?.origin ?? origin) : origin;
	const guest = page.session;
	page.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
	let message = "";
	let showSignIn = false;
	let idle = false;
	let tediBeforeIdle = false;
	let usingSaved = false;
	let signingIn = false;
	let loaded = false;
	let timer: ReturnType<typeof setTimeout>;
	let refusedRequest: string | undefined;
	function layoutToolbar() {
		surface.setToolbarHeight(
			(width) =>
				(surface.mini ? 0 : TOOLBAR_HEIGHT) +
				Math.max(
					ROW_HEIGHT,
					statusHeight(message, width - (width <= 420 ? 30 : 170)),
				) +
				(width <= 420 ? 30 : 0) +
				ROW_HEIGHT * (Number(downloads.shown) + Number(showSignIn)) +
				confirm.height +
				requests.height(width),
		);
	}
	surface.setOnMini(layoutToolbar);
	surface.setPageFit(pageInMini(emulatePage(page)));
	function used() {
		if (idle || surface.closed) return;
		clearTimeout(timer);
		timer = setTimeout(() => {
			if (signedIn) return close();
			idle = true;
			tediBeforeIdle = !control.human;
			if (tediBeforeIdle) control.transfer();
			render();
		}, IDLE_MS);
	}
	surface.onClosed(() => clearTimeout(timer));
	surface.onClosed(() => confirm.cancel());
	function refused(reason: string) {
		if (surface.closed) return;
		refusedRequest = reason;
		requests.note(reason);
	}
	page.on("login", (event, _details, _auth, callback) => {
		event.preventDefault();
		callback();
		refused(
			"The site’s sign-in prompt was canceled. Open the site in your own tab to sign in.",
		);
	});
	guardBrowserNavigation(
		page,
		(value) => {
			const next = secureBrowserUrl(value);
			return Boolean(
				next && !browserNetworkRefusal(value) && control.allows(next),
			);
		},
		(value) => {
			refused(
				browserNetworkRefusal(value) ??
					`The Tedi can only use ${site}. Choose Take control to follow a link to another site.`,
			);
		},
		false,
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
			control.human
				? null
				: { name, origin: currentOrigin(), files: chatFiles() },
	});
	const confirm = tabConfirm({
		update(code) {
			if (!surface.closed) void chrome.executeJavaScript(code).catch(() => {});
		},
		onRow() {
			if (!surface.closed) layoutToolbar();
		},
		who: () => ({ name, site: address()?.host || site }),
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
		tedi: () => (control.human ? null : name),
		pauseTedi() {
			if (!control.human) control.transfer();
		},
		resumeTedi() {
			if (control.human && !idle && !signingIn) control.transfer();
		},
		tellTedi: downloads.leaveNotice,
		maySend: (sent) => control.maySend(sent),
		canOpen: () => false,
	});
	const control = controlPage(page, origin, {
		...(signedIn ? { publicSites: true, shared: true } : {}),
		confirm,
		askToRecord: true,
		allowsRequest({ url: target, resourceType }) {
			const protocol = URL.parse(target)?.protocol;
			if (
				resourceType !== "mainFrame" &&
				["about:", "blob:", "data:"].includes(protocol ?? "")
			)
				return true;
			const reason = browserNetworkRefusal(target);
			if (reason) {
				if (resourceType === "mainFrame") queueMicrotask(() => refused(reason));
				else if (resourceType === "subFrame")
					queueMicrotask(() => {
						if (!surface.closed) requests.note(reason);
					});
				return false;
			}
			return true;
		},
		onAct: requests.tediActs,
		asking: () => requests.asking,
		recorder,
		downloads,
		cursor: surface.cursor,
		passkeys: surface.passkeys,
		drawnWidth: () => surface.pageBounds().width,
		drawn: surface.drawn,
		onInput() {
			if (!control.human) control.transfer();
		},
		onTransfer() {
			render();
			requests.controlChanged();
			if (!control.human) return;
			if (surface.visible && !idle && !requests.asking) page.focus();
		},
		onClose() {
			close();
			return "Closed";
		},
		pickFiles(multiple) {
			return pickBrowserFiles(
				surface,
				`The Tedi using this tab asks for a file. ${currentOrigin()} receives what you pick.`,
				multiple,
			);
		},
	});
	layoutToolbar();
	page.on("input-event", () => {
		if (control.human) used();
	});
	chrome.on("input-event", () => used());
	function render() {
		if (!loaded || surface.closed) return;
		requests.renderSite();
		const { human } = control;
		const host = address()?.host || site;
		const onSite = control.onSite();
		message = idle
			? IDLE
			: signingIn
				? `Opening ${site} with your saved sign-ins.`
				: requests.asking
					? `${name} is paused until you answer the site.`
					: control.atPassword
						? "Only you can fill this field. Sign in, then hand back."
						: human
							? `You have control. ${name} is paused.`
							: usingSaved || signedIn
								? `${name} can use your sign-in on ${host} until you stop or leave this chat.`
								: `${name} is using this private tab. It started signed out to protect your accounts.`;
		showSignIn =
			!signedIn &&
			!idle &&
			!signingIn &&
			!usingSaved &&
			onSite &&
			!requests.asking;
		layoutToolbar();
		void chrome
			.executeJavaScript(
				`{
				document.querySelector("#host").textContent=${JSON.stringify(host)};
				document.querySelector("#share .banner-text").textContent=${JSON.stringify(message)};
				document.querySelector("#share").classList.toggle("human",${human});
				document.querySelector("#control").textContent="${!human ? "Take control" : onSite ? "Hand back" : "Return to site"}";
				document.querySelector("#control").hidden=${idle || signingIn || requests.asking};
				document.querySelector("#continue").hidden=${!idle};
				document.querySelector("#sign-in").hidden=${!showSignIn};
				const saved=document.querySelector("#saved");
				saved.title=saved.firstElementChild.textContent=${JSON.stringify(`Use my sign-ins on ${site}`)};
				document.querySelector("#recording").hidden=${!recorder.current};
				}`,
			)
			.catch(close);
	}
	async function useSavedSignIns() {
		if (!showSignIn || !(await chatIsOpen()) || !showSignIn || surface.closed)
			return;
		const handBack = !control.human;
		signingIn = true;
		if (handBack) control.transfer();
		render();
		try {
			// Older Tedi tabs and Default tabs both stored sign-ins. Default wins
			// when there is a cookie with the same name and path.
			const saved = await Promise.all(
				["persist:tedix-agent-browser", DEFAULT_TAB_PARTITION].map(
					(partition) => session.fromPartition(partition).cookies.get({}),
				),
			);
			if (!(await chatIsOpen()) || surface.closed) return close();
			const cookies = tabSignInCookies(origin, saved.flat());
			if (!cookies.length) {
				requests.note(
					`There is no saved sign-in for ${site}. Choose Sign in here to sign in yourself.`,
				);
				return;
			}
			const results = await Promise.allSettled(
				cookies.map((cookie) => guest.cookies.set(cookie)),
			);
			if (surface.closed) {
				await guest.clearStorageData();
				return;
			}
			if (!(await chatIsOpen())) return close();
			if (results.some((result) => result.status === "rejected")) {
				try {
					await guest.clearStorageData({ storages: ["cookies"] });
				} catch {
					return close();
				}
				requests.note(
					`The saved sign-in for ${site} could not be copied. Choose Sign in here to sign in yourself.`,
				);
				return;
			}
			usingSaved = true;
			await page.loadURL(url);
		} catch {
			if (!surface.closed)
				requests.note(
					`Tedix could not open ${site} with saved sign-ins. Choose Stop and reopen the tab to sign in here.`,
				);
		} finally {
			signingIn = false;
			if (handBack && !idle && control.human && !surface.closed)
				control.transfer();
			render();
		}
	}
	chrome.on("will-navigate", (event, destination) => {
		event.preventDefault();
		const target = URL.parse(destination);
		if (
			target &&
			(downloads.handle(target) ||
				confirm.handle(target) ||
				requests.handle(target))
		)
			return;
		switch (destination) {
			case "https://controls.invalid/back":
				if (control.human && page.navigationHistory.canGoBack())
					page.navigationHistory.goBack();
				break;
			case "https://controls.invalid/control":
				if (idle || signingIn) break;
				if (control.human && !control.onSite())
					void page.loadURL(url).catch(() => {});
				else control.transfer();
				break;
			case "https://controls.invalid/continue":
				void chatIsOpen()
					.then((open) => {
						if (!open) return close();
						if (!idle || surface.closed) return;
						idle = false;
						if (tediBeforeIdle && control.human) control.transfer();
						used();
						render();
					})
					.catch(close);
				break;
			case "https://controls.invalid/sign-in":
				if (showSignIn && !control.human) control.transfer();
				if (showSignIn) page.focus();
				break;
			case "https://controls.invalid/saved":
				void useSavedSignIns().catch(close);
				break;
			case "https://controls.invalid/stop-recording":
				void recorder.stop();
				break;
			case "https://controls.invalid/close":
				close();
				break;
		}
	});
	try {
		if (!signedIn) {
			const proxy = await startPublicBrowserProxy((host) => {
				if (!surface.closed && (host === site || host === address()?.hostname))
					refused(PRIVATE_BROWSER_REFUSED);
			});
			if (surface.closed) {
				proxy.close();
				throw Error();
			}
			surface.onClosed(proxy.close);
			await guest.setProxy({
				mode: "fixed_servers",
				proxyRules: proxy.proxyRules,
				proxyBypassRules: "<-loopback>",
			});
		}
		await chrome.loadURL(
			"data:text/html;charset=utf-8," + encodeURIComponent(toolbar),
		);
		page.on("did-navigate", render);
		loaded = true;
		downloads.setWorkspace(chatFiles());
		render();
		// A page can ask for a passkey as soon as it loads.
		if (!(await surface.passkeys.ready()) || !(await control.ready()))
			throw Error();
	} catch {
		close();
		throw Error("Tedix could not start a protected tab.");
	}
	used();
	return {
		close,
		async load() {
			try {
				await page.loadURL(url);
				return refusedRequest;
			} catch {
				const note =
					refusedRequest ??
					`${site} could not open in this tab. Check the link or open the site in your own tab.`;
				refused(note);
				return note;
			}
		},
		place(slot: Electron.Rectangle | null, mini = false) {
			if (surface.closed) return;
			if (!slot) {
				if (surface.shown) control.interrupt();
				surface.hide();
				return;
			}
			place(slot, mini);
			surface.show();
		},
		get origin() {
			return currentOrigin();
		},
		signedIn,
		get paused() {
			return idle || signingIn || control.human;
		},
		get recording() {
			return Boolean(recorder.current);
		},
		async run(
			action: BrowserAction,
			largePicture?: boolean,
			browserMessageAt?: number,
		) {
			if (signedIn && !browserMessageAt)
				return "Wait for the person to ask in this chat.";
			if (action.action === "close") {
				close();
				return "Closed";
			}
			if (idle) return IDLE;
			if (signingIn)
				return "Wait for the tab to finish opening with the person's sign-ins.";
			if (!surface.visible)
				return "This tab is out of view. Show Browser beside the chat so the person can see the Tedi use it.";
			if (!control.human || signedIn) used();
			if (action.action === "snapshot" && refusedRequest && !control.human) {
				const reason = refusedRequest;
				refusedRequest = undefined;
				return reason;
			}
			return control.run(action, largePicture, browserMessageAt);
		},
	};
}
