import {
	chmodSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { app, BrowserWindow, shell } from "electron";
import { desktopChannel, desktopProtocol, isolatedDesktop } from "./channel";
import { osOrigin, tell, windowState } from "./desktop-window-state";
import { log } from "./log";
import { offerKeysToOrganization } from "./organization-keys";
import { isOsHost, workLinkPage } from "./navigation";
import { focusLoginRecovery } from "./setup-login-recovery";
import { saveSettings, settings } from "./setup-runtime";
import { appSignInCode } from "./setup-sign-ins";
import { type AppSignIn, setAppSignIn, setupState } from "./setup-state";

interface BrowserSignIn {
	privateKey: JsonWebKey;
	publicKey: string;
	expires: number;
	/** The Tedix OS address the browser signs in at; the finish page loads there too. */
	origin?: string;
}

/** A missing, unreadable or malformed file is no sign-in waiting. */
export function readBrowserSignIn(path: string): BrowserSignIn | undefined {
	try {
		const pending: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (pending && typeof pending === "object") return pending as BrowserSignIn;
	} catch {
		/* No file or a partial one. */
	}
	return undefined;
}

/**
 * The file holds the private key, so it is written owner-only beside the old
 * one and renamed over it: an existing file never keeps wider permissions and
 * a crash never leaves half of it.
 */
export function writeBrowserSignIn(path: string, pending: BrowserSignIn): void {
	const temp = `${path}.tmp`;
	writeFileSync(temp, JSON.stringify(pending), { mode: 0o600 });
	chmodSync(temp, 0o600);
	renameSync(temp, path);
}

export function createDesktopSignIn({
	clearTrayCount,
	setMenu,
	showMain,
	closeSettings,
	checkThisMac,
	refreshSetupAndResume,
	openSetup,
	openSettings,
}: {
	clearTrayCount: () => void;
	setMenu: () => void;
	showMain: () => void;
	closeSettings: () => void;
	checkThisMac: () => void;
	refreshSetupAndResume: () => Promise<void>;
	openSetup: () => void;
	openSettings: (section: "coding-tools") => void;
}) {
	/** A `tedix://` link that arrived before the window existed. */
	let startLink: string | undefined;

	function isTedixPage(url: string): boolean {
		const target = URL.parse(url);
		return (
			target?.protocol === "https:" &&
			(target.hostname === "tedix.dev" ||
				target.hostname.endsWith(".tedix.dev"))
		);
	}

	/**
	 * The browser sign-in in progress: the key pair made for it. It is kept in a
	 * file in the app's own data folder, next to the session it leads to, so
	 * quitting the app between the two steps does not lose it.
	 */
	const SIGN_IN_WAIT_MS = 30 * 60_000;
	const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;
	const browserSignInFile = () =>
		join(app.getPath("userData"), "browser-sign-in.json");

	function pendingBrowserSignIn(): BrowserSignIn | undefined {
		const pending = readBrowserSignIn(browserSignInFile());
		if (!pending) return undefined;
		if (pending.expires > Date.now()) return pending;
		rmSync(browserSignInFile(), { force: true });
		log("sign-in: nobody finished the browser sign-in in 30 minutes");
		return undefined;
	}

	/**
	 * Who is signed in to Tedix in this app's window. The Tedix OS page asks its
	 * own server and hands back the name and email; the app never sees the
	 * session itself. An answer that is neither yes nor no keeps the last one.
	 */
	let appSignIn: AppSignIn = {
		state: "unknown",
		name: "",
		email: "",
		waiting: false,
	};
	let signInRead = 0;
	async function readAppSignIn(): Promise<void> {
		const view = windowState.os;
		if (!view || view.webContents.isDestroyed()) return;
		const read = ++signInRead;
		const next = { ...appSignIn };
		try {
			// Only a Tedix OS page can ask; on any other page the last answer stays.
			if (!isOsHost(URL.parse(view.webContents.getURL())?.host ?? ""))
				throw new Error("not on Tedix OS");
			const answer = (await view.webContents.executeJavaScript(
				`fetch("/auth/session-broker/status", { cache: "no-store" }).then(
				async (response) => ({ status: response.status, ...(await response.json()) }),
			)`,
			)) as {
				status: number;
				authenticated?: boolean;
				renewalRequired?: boolean;
				user?: { name?: string; email?: string };
			};
			if (answer.authenticated === true) {
				next.state = "in";
				next.email = String(answer.user?.email ?? "");
				next.name = String(answer.user?.name ?? "");
			} else if (
				answer.authenticated === false &&
				!answer.renewalRequired &&
				answer.status < 500
			) {
				next.state = "out";
				next.email = next.name = "";
			}
		} catch {
			/* Offline or Tedix OS did not answer: keep what was known. */
		}
		// A slow response from the login page can arrive after the signed-in page.
		if (read !== signInRead || view.webContents.isDestroyed()) return;
		// Tedix OS waits to be opened: nobody signed in to this app since the
		// setup or since Tedix on this Mac was chosen.
		if (windowState.osPageOnShow && next.state === "unknown")
			next.state = "out";
		// Signed in: the next start opens Tedix again instead of Tedix on this Mac.
		if (next.state === "in" && settings().onThisMac)
			saveSettings({ onThisMac: undefined });
		if (next.state === "in" && pendingBrowserSignIn()) {
			// Signed in another way while the browser sign-in was still waiting.
			rmSync(browserSignInFile(), { force: true });
		}
		next.waiting = next.state !== "in" && Boolean(pendingBrowserSignIn());
		if (next.state !== appSignIn.state)
			log(
				`sign-in: ${next.state === "in" ? "signed in to Tedix in this app" : next.state === "out" ? "not signed in to Tedix in this app" : "could not tell"}`,
			);
		const menuChanged =
			next.state !== appSignIn.state || next.name !== appSignIn.name;
		const signedIn = next.state === "in" && appSignIn.state !== "in";
		if (next.state !== appSignIn.state || next.email !== appSignIn.email)
			clearTrayCount();
		appSignIn = next;
		setAppSignIn(next);
		if (menuChanged) setMenu();
		if (signedIn && windowState.setupWindow) void refreshSetupAndResume();
		const page = URL.parse(view.webContents.getURL());
		if (signedIn && page && isOsHost(page.host))
			void offerKeysToOrganization(view.webContents.session, page.origin);
	}

	/**
	 * Google and Apple refuse to sign people in inside an app window, so this
	 * opens Tedix OS in the person's normal browser. The browser gets a public
	 * key made here; the code it sends back (`tedix://sign-in?code=…`) is sealed
	 * to that key, so only this app can read it. Choosing this again while a
	 * sign-in is waiting reuses its key, so every open browser tab still works.
	 */
	async function signInWithBrowser(): Promise<void> {
		const pending = await prepareSignIn();
		const page = new URL("/auth/desktop/sign-in", pending.origin);
		page.searchParams.set("key", pending.publicKey);
		if (isolatedDesktop) page.searchParams.set("channel", desktopChannel);
		try {
			await shell.openExternal(page.href);
		} catch {
			// Never log the sign-in link or pass it to the renderer.
			const message =
				"Tedix could not open your browser. Check your default browser and try again.";
			if (windowState.setupWindow && setupState().steps["app-sign-in"]?.working)
				throw new Error(message);
			return signInFailed("browser did not open", message);
		}
		appSignIn = { ...appSignIn, waiting: true };
		setAppSignIn(appSignIn);
	}

	async function signIn(): Promise<void> {
		if (pendingBrowserSignIn()) return signInWithBrowser();
		const pending = await prepareSignIn();
		let code: string;
		try {
			code = await appSignInCode(
				pending.origin ?? osOrigin(),
				pending.publicKey,
			);
		} catch (error) {
			log(`sign-in: command-line login not used (${(error as Error).message})`);
			return signInWithBrowser();
		}
		log("sign-in: received a code from the command-line tool");
		await finishBrowserSignIn(code);
	}

	/** The key this app's sign-in is sealed to, reused while one is waiting. */
	async function prepareSignIn(): Promise<BrowserSignIn> {
		let pending = pendingBrowserSignIn();
		log(`sign-in: started (${pending ? "same" : "new"} request)`);
		if (!pending) {
			const pair = await crypto.subtle.generateKey(ECDH, true, ["deriveBits"]);
			pending = {
				privateKey: await crypto.subtle.exportKey("jwk", pair.privateKey),
				publicKey: Buffer.from(
					await crypto.subtle.exportKey("raw", pair.publicKey),
				).toString("base64url"),
				expires: 0,
			};
		}
		// The address the view is on now, so the session is made where it is used.
		const viewing = URL.parse(windowState.os?.webContents.getURL() ?? "");
		pending.origin =
			viewing && isOsHost(viewing.host) ? viewing.origin : osOrigin();
		pending.expires = Date.now() + SIGN_IN_WAIT_MS;
		writeBrowserSignIn(browserSignInFile(), pending);
		return pending;
	}

	/** Says why the sign-in did not finish and offers to start it again. */
	async function signInFailed(reason: string, what: string): Promise<void> {
		log(`sign-in: failed (${reason})`);
		const again = await tell(
			"Sign-in did not finish",
			`${what} Choose Sign In with Browser again.`,
			["Sign In with Browser", "Cancel"],
		);
		if (again === 0) await signInWithBrowser();
	}

	/**
	 * Opens the code with the steps of `openDesktopSignInCode` in
	 * `packages/auth/src/desktop-sign-in-code.ts`. Throws when the code was made
	 * for another request.
	 */
	async function openSignInCode(
		privateKey: JsonWebKey,
		code: string,
	): Promise<string> {
		const bytes = Buffer.from(code, "base64url");
		if (bytes.length < 78) throw new Error("Too short");
		const sender = await crypto.subtle.importKey(
			"raw",
			bytes.subarray(0, 65),
			ECDH,
			false,
			[],
		);
		const shared = await crypto.subtle.importKey(
			"raw",
			await crypto.subtle.deriveBits(
				{ name: "ECDH", public: sender },
				await crypto.subtle.importKey("jwk", privateKey, ECDH, false, [
					"deriveBits",
				]),
				256,
			),
			"HKDF",
			false,
			["deriveKey"],
		);
		const key = await crypto.subtle.deriveKey(
			{
				name: "HKDF",
				hash: "SHA-256",
				salt: new Uint8Array(32),
				info: new TextEncoder().encode("tedix-desktop-sign-in"),
			},
			shared,
			{ name: "AES-GCM", length: 256 },
			false,
			["decrypt"],
		);
		return new TextDecoder().decode(
			await crypto.subtle.decrypt(
				{ name: "AES-GCM", iv: bytes.subarray(65, 77) },
				key,
				bytes.subarray(77),
			),
		);
	}

	/**
	 * Finishes a sign-in started with the browser: opens the code and loads the
	 * one-time sign-in token it holds in the Tedix OS view. Every way this can
	 * fail tells the person and is logged.
	 */
	async function finishBrowserSignIn(code: string): Promise<void> {
		const view = windowState.os;
		if (!view) return;
		const pending = pendingBrowserSignIn();
		if (!pending) await readAppSignIn();
		// A code from an older browser tab while this app is already signed in:
		// nothing is missing, so there is nothing to say.
		if (!pending && appSignIn.state === "in")
			return log("sign-in: code ignored, already signed in");
		if (!pending)
			return signInFailed(
				"no request waiting",
				"This app was not waiting for a sign-in, or it waited longer than 30 minutes.",
			);
		let token: string;
		try {
			token = await openSignInCode(pending.privateKey, code);
		} catch {
			return signInFailed(
				"code is for another request",
				"The browser page belonged to an earlier sign-in or to another copy of the app.",
			);
		}
		rmSync(browserSignInFile(), { force: true });
		log("sign-in: code opened, loading the finish page");
		// The page signs in a moment after it loads.
		setTimeout(() => void readAppSignIn(), 4000);
		const finish = new URL("/login", pending.origin ?? osOrigin());
		// The changing value makes this a full page load even when the view is
		// already on `/login`; a change of only the part after `#` loads nothing.
		finish.searchParams.set("attempt", String(Date.now()));
		finish.hash = new URLSearchParams({ "desktop-sign-in": token }).toString();
		try {
			await view.webContents.loadURL(finish.href);
		} catch (error) {
			// The page moving on before it finished loading is the sign-in working.
			if ((error as { code?: string }).code === "ERR_ABORTED") return;
			return signInFailed(
				"finish page did not load",
				"Tedix OS could not be reached. Check your connection.",
			);
		}
	}

	/**
	 * `tedix://sign-in?link=<emailed link>`: the Tedix OS sign-in page sends this
	 * from the browser so the emailed link finishes in this window instead.
	 * `tedix://sign-in?code=<code>` finishes a sign-in started with the browser.
	 * `tedix://setup` opens Settings at Agents, or the first-run setup
	 * while this Mac is not set up yet.
	 * `tedix://work?item=<uuid>` or `?run=<id>`, from `tedix open`, shows that
	 * Work Item or run; see `workLinkPage`.
	 */
	function openAppLink(value: string | undefined): void {
		const target = URL.parse(value ?? "");
		if (
			target?.protocol !== `${desktopProtocol}:` ||
			!["sign-in", "setup", "reconnect", "work"].includes(target.host)
		)
			return;
		if (!windowState.os) {
			startLink = value;
			return;
		}
		if (target.host === "work") {
			const current = URL.parse(windowState.os.webContents.getURL());
			const page = workLinkPage(
				target.href,
				desktopProtocol,
				current && isOsHost(current.host) ? current.origin : osOrigin(),
			);
			if (!page) return log("link: ignored, not a Work Item or run link");
			log("link: Work page asked for");
			showMain();
			closeSettings();
			void windowState.os.webContents.loadURL(page).catch(() => {});
			return;
		}
		if (target.host === "reconnect") {
			const machine = target.searchParams.get("machine");
			const workspace = target.searchParams.get("workspace");
			if (!machine || machine === hostname())
				focusLoginRecovery(workspace ?? "");
			return checkThisMac();
		}
		// `tedix://setup`: the Tedix OS page's "Set up this Mac" button.
		if (target.host === "setup") {
			log("link: setup asked for");
			return setupState().open ? openSetup() : openSettings("coding-tools");
		}
		const code = target.searchParams.get("code");
		if (code) {
			log("link: sign-in code received");
			if (windowState.setupWindow) windowState.setupWindow.show();
			else showMain();
			void finishBrowserSignIn(code);
			return;
		}
		const link = target.searchParams.get("link") ?? "";
		if (!isTedixPage(link))
			return log("link: ignored, not a Tedix sign-in link");
		log("link: emailed sign-in link received");
		showMain();
		finishSignIn(link);
	}

	/**
	 * Opens a sign-in link in a hidden window that shares the main view's
	 * session, so the page that asked for the link stays open and continues by
	 * itself. Loading the link in the main view replaces that page and ends on
	 * "you can close this window". If the main view is still on the sign-in page
	 * afterwards, it reloads Tedix OS with the session the link created.
	 */
	function finishSignIn(link: string): void {
		const view = windowState.os;
		if (!view) return;
		const helper = new BrowserWindow({
			show: false,
			webPreferences: {
				partition: "persist:tedix-os",
				contextIsolation: true,
				nodeIntegration: false,
				sandbox: true,
			},
		});
		helper.webContents.setUserAgent(view.webContents.getUserAgent());
		void helper.loadURL(link);
		setTimeout(() => {
			if (!helper.isDestroyed()) helper.destroy();
			if (view.webContents.isDestroyed()) return;
			if (URL.parse(view.webContents.getURL())?.pathname === "/login")
				void view.webContents.loadURL(`${osOrigin()}/chat`);
		}, 8000);
	}

	return {
		openAppLink,
		readAppSignIn,
		signIn,
		get appSignIn() {
			return appSignIn;
		},
		get startLink() {
			return startLink;
		},
	};
}
