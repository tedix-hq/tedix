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

/**
 * The page that signs the view in with the one-time token. The changing value
 * makes this a full page load even when the view is already on `/login`; a
 * change of only the part after `#` loads nothing.
 */
export function signInFinishPage(
	origin: string,
	token: string,
	attempt: number,
): string {
	const finish = new URL("/login", origin);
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
