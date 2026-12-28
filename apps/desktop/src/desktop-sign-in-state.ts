import type { AppSignIn } from "./setup-state";

export interface BrowserSignIn {
	privateKey: JsonWebKey;
	publicKey: string;
	expires: number;
	/** The Tedix OS address the browser signs in at; the finish page loads there too. */
	origin?: string;
}

/** How long a browser sign-in waits for its code. */
export const SIGN_IN_WAIT_MS = 30 * 60_000;
const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;

/** What `/auth/session-broker/status` answers on a Tedix OS page. */
export interface SessionStatus {
	status: number;
	authenticated?: boolean;
	renewalRequired?: boolean;
	user?: { name?: string; email?: string };
}

/** An answer that is neither yes nor no keeps the last known state. */
export function appSignInFromStatus(
	previous: AppSignIn,
	answer: SessionStatus,
): AppSignIn {
	if (answer.authenticated === true)
		return {
			...previous,
			state: "in",
			email: String(answer.user?.email ?? ""),
			name: String(answer.user?.name ?? ""),
		};
	if (
		answer.authenticated === false &&
		!answer.renewalRequired &&
		answer.status < 500
	)
		return { ...previous, state: "out", email: "", name: "" };
	return { ...previous };
}

export function isTedixPage(url: string): boolean {
	const target = URL.parse(url);
	return (
		target?.protocol === "https:" &&
		(target.hostname === "tedix.dev" || target.hostname.endsWith(".tedix.dev"))
	);
}

/** A new key pair for a browser sign-in; the caller sets its origin and expiry. */
export async function newBrowserSignIn(): Promise<BrowserSignIn> {
	const pair = await crypto.subtle.generateKey(ECDH, true, ["deriveBits"]);
	return {
		privateKey: await crypto.subtle.exportKey("jwk", pair.privateKey),
		publicKey: Buffer.from(
			await crypto.subtle.exportKey("raw", pair.publicKey),
		).toString("base64url"),
		expires: 0,
	};
}

/** The Tedix OS page the browser opens, carrying this app's public key. */
export function browserSignInPage(
	origin: string,
	publicKey: string,
	channel?: string,
): string {
	const page = new URL("/auth/desktop/sign-in", origin);
	page.searchParams.set("key", publicKey);
	if (channel) page.searchParams.set("channel", channel);
	return page.href;
}

/** Opens a new sign-in form for the app's own window, signed in or not. */
export function signInStartPage(origin: string): string {
	const start = new URL("/auth/session-broker/start", origin);
	start.searchParams.set("prompt", "login");
	start.searchParams.set("redirect_to", "/");
	return start.href;
}

/** A sign-in form page of Tedix OS, with the request it belongs to. */
function signInForm(url: string): { page: URL; request: string } | undefined {
	const page = URL.parse(url);
	const requests = page?.searchParams.getAll("intent") ?? [];
	if (
		!page ||
		!isTedixPage(url) ||
		page.pathname !== "/login" ||
		requests.length !== 1 ||
		!requests[0]
	)
		return undefined;
	return { page, request: `${page.origin} ${requests[0]}` };
}

/** How long Tedix OS keeps a sign-in form's request. */
const EMAIL_SIGN_IN_MS = 10 * 60_000;

/**
 * The sign-in forms this app's window opened. An emailed link finishes here
 * only when it answers one of them, in time and once.
 */
export function createEmailSignIns(now: () => number = Date.now) {
	const opened = new Map<string, number>();
	const used = new Set<string>();
	return {
		opened(url: string): void {
			const form = signInForm(url);
			if (form && !opened.has(form.request)) opened.set(form.request, now());
		},
		accept(link: string): "accepted" | "not asked for" | "expired" | "used" {
			const form = signInForm(link);
			const since = form && opened.get(form.request);
			const code = form?.page.searchParams.get("t");
			if (since === undefined || !code || form?.page.hash)
				return "not asked for";
			if (now() - since > EMAIL_SIGN_IN_MS) return "expired";
			if (used.has(code)) return "used";
			used.add(code);
			return "accepted";
		},
	};
}

export const emailSignIns = createEmailSignIns();

/** A finish step in an address; only this app's own code loads one. */
export function isSignInFinish(url: string): boolean {
	return new URLSearchParams(URL.parse(url)?.hash.slice(1)).has(
		"desktop-sign-in",
	);
}

/**
 * The page that signs the view in with the one-time token, on the form the
 * app just opened. The changing value makes this a full page load; a change of
 * only the part after `#` loads nothing.
 */
export function signInFinishPage(
	form: string,
	token: string,
	attempt: number,
): string | undefined {
	const finish = signInForm(form)?.page;
	if (!finish) return undefined;
	finish.searchParams.set("attempt", String(attempt));
	finish.hash = new URLSearchParams({ "desktop-sign-in": token }).toString();
	return finish.href;
}

/**
 * Opens the code with the steps of `openDesktopSignInCode` in
 * `packages/auth/src/desktop-sign-in-code.ts`. Throws when the code was made
 * for another request.
 */
export async function openSignInCode(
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
