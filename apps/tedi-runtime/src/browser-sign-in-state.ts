import {
	decryptBrowserSignIn,
	encryptBrowserSignIn,
} from "@tedix/db/utils/secrets-encryption";
import type { CdpConnection } from "agents/browser";
import * as z from "zod";
import { siteHosts } from "./signed-in-site";

const cookie = z.object({
	name: z.string(),
	value: z.string(),
	/** With a leading dot when the site shares it with its subdomains. */
	domain: z.string(),
	path: z.string(),
	/** Seconds since 1970; absent for a cookie that ends with the browser. */
	expires: z.number().optional(),
	httpOnly: z.boolean(),
	secure: z.boolean(),
	sameSite: z.enum(["Strict", "Lax", "None"]).optional(),
	partitionKey: z
		.object({ topLevelSite: z.string(), hasCrossSiteAncestor: z.boolean() })
		.optional(),
});
const signInState = z.object({
	cookies: z.array(cookie),
	/** Local storage entries by origin. */
	localStorage: z.array(
		z.object({
			origin: z.string(),
			items: z.array(z.tuple([z.string(), z.string()])),
		}),
	),
});
/** What keeps a person signed in to one site. Only ever stored encrypted. */
export type BrowserSignInState = z.infer<typeof signInState>;

const MAX_COOKIES = 200;
const MAX_STATE_CHARS = 200_000;

interface SignInOwner {
	organizationId: string;
	userId: string;
	site: string;
}
/** Each person's sign-in to each site has its own key. */
const keyScope = (owner: SignInOwner) =>
	`${owner.organizationId}:${owner.userId}:${owner.site}`;

export async function sealSignInState(
	masterKey: string,
	owner: SignInOwner,
	state: BrowserSignInState,
): Promise<string> {
	return encryptBrowserSignIn(masterKey, keyScope(owner), withinLimit(state));
}

export async function openSignInState(
	masterKey: string,
	owner: SignInOwner,
	sealed: string,
): Promise<BrowserSignInState> {
	return signInState.parse(
		JSON.parse(await decryptBrowserSignIn(masterKey, keyScope(owner), sealed)),
	);
}

/** A cookie the browser would send to one of the site's own two hosts. */
function sentToSite(site: string, domain: string): boolean {
	return siteHosts(site).some((host) =>
		domain.startsWith(".")
			? host === domain.slice(1) || host.endsWith(domain)
			: host === domain,
	);
}

/** Read the site's cookies and its open tabs' local storage. */
export async function captureSignInState(
	cdp: CdpConnection,
	site: string,
): Promise<BrowserSignInState> {
	const { cookies } = await cdp.send("Storage.getCookies", {});
	const state: BrowserSignInState = {
		cookies: cookies
			.filter((entry) => sentToSite(site, entry.domain))
			.slice(0, MAX_COOKIES)
			.map((entry) => cookie.parse({ ...entry, expires: expiry(entry) })),
		localStorage: [],
	};
	const { targetInfos } = await cdp.send("Target.getTargets", {});
	for (const target of targetInfos) {
		if (target.type !== "page" || !URL.canParse(target.url)) continue;
		const { origin, protocol, hostname } = new URL(target.url);
		if (
			protocol !== "https:" ||
			!siteHosts(site).includes(hostname) ||
			state.localStorage.some((entry) => entry.origin === origin)
		)
			continue;
		const sessionId = await cdp.attachToTarget(target.targetId);
		const { entries } = await cdp.send(
			"DOMStorage.getDOMStorageItems",
			{ storageId: { securityOrigin: origin, isLocalStorage: true } },
			{ sessionId },
		);
		if (entries.length)
			state.localStorage.push({
				origin,
				items: entries.map(([key = "", value = ""]) => [key, value]),
			});
	}
	return state;
}

/** Large local storage is usually a cache. The cookies come first. */
function withinLimit(state: BrowserSignInState): string {
	const all = JSON.stringify(state);
	if (all.length <= MAX_STATE_CHARS) return all;
	const cookies = JSON.stringify({ ...state, localStorage: [] });
	if (cookies.length > MAX_STATE_CHARS)
		throw new Error("The site's cookies are too large to keep.");
	return cookies;
}

function expiry(entry: { session: boolean; expires: number }) {
	return entry.session || entry.expires <= 0 ? undefined : entry.expires;
}

export async function restoreCookies(
	cdp: CdpConnection,
	state: BrowserSignInState,
): Promise<void> {
	if (!state.cookies.length) return;
	await cdp.send("Storage.setCookies", {
		cookies: state.cookies.map(({ domain, ...entry }) => ({
			...entry,
			// A cookie without a leading dot belongs to that host alone. Naming
			// its domain would share it with every subdomain.
			...(domain.startsWith(".")
				? { domain }
				: { url: `https://${domain}${entry.path}` }),
		})),
	});
}

/** Local storage can only be written while a page of that origin is open. */
export async function restoreLocalStorage(
	cdp: CdpConnection,
	sessionId: string,
	entry: BrowserSignInState["localStorage"][number],
): Promise<void> {
	for (const [key, value] of entry.items)
		await cdp.send(
			"DOMStorage.setDOMStorageItem",
			{
				storageId: { securityOrigin: entry.origin, isLocalStorage: true },
				key,
				value,
			},
			{ sessionId },
		);
}

const MIN_SECRET_CHARS = 12;

/** Every string in a stored value that could be a token, not page text. */
function tokens(value: string): string[] {
	const found: string[] = [];
	const visit = (item: unknown) => {
		if (typeof item === "string") {
			if (
				item.length >= MIN_SECRET_CHARS &&
				!/\s/.test(item) &&
				!/^https?:/.test(item)
			)
				found.push(item);
		} else if (item && typeof item === "object")
			for (const child of Object.values(item)) visit(child);
	};
	try {
		visit(JSON.parse(value));
	} catch {
		// Not JSON: the value itself is the candidate.
	}
	visit(value);
	return found;
}

/** Blank the saved cookies and tokens in text a tedi is about to read. */
export function withoutSignInSecrets(
	text: string,
	states: readonly BrowserSignInState[],
): string {
	const secrets = new Set<string>();
	for (const state of states)
		for (const value of [
			...state.cookies.map((entry) => entry.value),
			...state.localStorage.flatMap(({ items }) =>
				items.map(([, stored]) => stored),
			),
		])
			for (const token of tokens(value))
				for (const form of spellings(token)) secrets.add(form);
	let clean = text;
	// Longest first, so a token inside a longer one leaves no remainder.
	for (const secret of [...secrets].sort((a, b) => b.length - a.length))
		clean = clean.replaceAll(secret, "[hidden]");
	return clean;
}

function spellings(token: string): string[] {
	const forms = [token, encodeURIComponent(token)];
	// Page text reaches the tedi as JSON, which escapes quotes and slashes.
	forms.push(JSON.stringify(token).slice(1, -1));
	try {
		const decoded = decodeURIComponent(token);
		if (decoded.length >= MIN_SECRET_CHARS)
			forms.push(decoded, JSON.stringify(decoded).slice(1, -1));
	} catch {
		// Not URL-encoded.
	}
	return forms;
}
