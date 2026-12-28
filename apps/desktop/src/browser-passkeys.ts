import { join } from "node:path";
import { app, type BaseWindow, dialog, webContents } from "electron";
import { holdDebugger, releaseDebugger } from "./page-debugger";

const pages = new WeakMap<Electron.WebContents, PagePasskeys>();

export const passkeyPreload = () =>
	join(app.getAppPath(), "out/browser-passkeys-preload.cjs");

/**
 * Passkey requests of one page. Chromium asks for a security key by itself, for
 * any script and without a permission, so a tedi's tab has to refuse them.
 */
export function pagePasskeys(
	page: Electron.WebContents,
	/** The tab's toolbar. */
	chrome: Electron.WebContents,
	/** The window that holds the tab now, for a question to the person. */
	host: () => BaseWindow,
) {
	const user = {};
	let refused = false;
	let waiting = false;
	let applied: Promise<boolean> = Promise.resolve(true);
	let onAsk = (_waiting: boolean) => {};
	page.ipc.on("browser-passkey", (event, now: unknown) => {
		if (event.senderFrame !== page.mainFrame) return;
		waiting = now === true;
		onAsk(waiting);
	});
	page.on("did-navigate", () => {
		if (!waiting) return;
		waiting = false;
		onAsk(false);
	});
	// Without its connection Chromium would ask for a real key again.
	page.debugger.on("detach", () => {
		if (refused) applied = Promise.resolve(false);
	});
	// Keys and the Mac's own AutoFill go where the focus is, and a person's click
	// gives it to the page even when the click itself is refused.
	const leavePage = () => {
		if (
			refused &&
			!page.isDestroyed() &&
			!chrome.isDestroyed() &&
			page.isFocused()
		)
			chrome.focus();
	};
	page.on("focus", () => setImmediate(leavePage));
	/** Ends what is still open, so the next one can ask the page again. */
	const cancel = () => {
		if (!page.isDestroyed()) page.send("browser-passkey-cancel");
	};
	async function apply(refuse: boolean) {
		try {
			if (refuse) {
				holdDebugger(page, user);
				// A test environment without any key: every request goes unanswered.
				await page.debugger.sendCommand("WebAuthn.enable", {});
				leavePage();
			} else {
				if (page.debugger.isAttached())
					await page.debugger.sendCommand("WebAuthn.disable");
				releaseDebugger(page, user);
			}
			cancel();
			return true;
		} catch {
			return false;
		}
	}
	const passkeys = {
		get refused() {
			return refused;
		},
		/** While a tedi acts. It may take a step only once `ready` says so. */
		setRefused(next: boolean) {
			if (next === refused || page.isDestroyed()) return;
			refused = next;
			applied = applied.then(() => apply(next));
		},
		ready: () => applied,
		/** The page asked for a passkey and still waits for it. */
		get waiting() {
			return waiting;
		},
		setOnAsk(next: typeof onAsk) {
			onAsk = next;
		},
		host,
	};
	pages.set(page, passkeys);
	return passkeys;
}
export type PagePasskeys = ReturnType<typeof pagePasskeys>;

const label = ({ name, displayName }: Electron.WebAuthnAccount) =>
	(name || displayName || "Unnamed passkey")
		.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}\s]+/gu, " ")
		.trim()
		.slice(0, 80);

/** Which of the accounts on their security key the person signs in with. */
async function chooseAccount({
	accounts,
	frame,
	relyingPartyId,
}: Electron.SelectWebauthnAccountDetails) {
	const page = frame && webContents.fromFrame(frame);
	const passkeys = page && pages.get(page);
	if (!passkeys || passkeys.refused) return;
	if (accounts.length === 1) return accounts[0]!.credentialId;
	const { response } = await dialog.showMessageBox(passkeys.host(), {
		type: "question",
		message: `Choose an account for ${relyingPartyId}`,
		buttons: [...accounts.map(label), "Cancel"],
		cancelId: accounts.length,
		defaultId: 0,
	});
	// The person can have handed the tab to a tedi meanwhile.
	return passkeys.refused ? undefined : accounts[response]?.credentialId;
}

/** Without an answer here Electron cancels every sign-in that needs a choice. */
export function answerPasskeyAccounts(session: Electron.Session) {
	session.on("select-webauthn-account", (_event, details, callback) => {
		void chooseAccount(details).then(callback, () => callback());
	});
}
