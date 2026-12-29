/**
 * Brings another browser's sign-ins into the Default tab profile, and takes
 * them out again. Only site names and counts leave this module: cookie values
 * go from the other browser's file to the Default profile and nowhere else.
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import {
	chromiumKey,
	decrypt,
	NeedsDiskAccess,
	readCookies,
	type CookieStore,
	type StoredCookie,
} from "./sign-in-cookies";
import {
	cookieFile,
	installedSources,
	listProfiles,
	type Profile,
	SOURCES,
	type Source,
} from "./sign-in-sources";
import { bareHost, sensitive, type Sensitive, siteOf } from "./sign-in-sites";

export type Choice = { source: string; profile: string };
export type BrowserChoice = {
	id: string;
	name: string;
	/** macOS asks for the Keychain before this one's sign-ins can be read. */
	keychain: boolean;
	profiles: Profile[];
};
export type SiteRow = { site: string; cookies: number; sensitive?: Sensitive };
export type Missed = "expired" | "apart" | "unreadable" | "refused";
export type BroughtSite = {
	site: string;
	brought: number;
	/** Of those brought, the ones that end when Tedix quits. */
	ending: number;
	missed: Partial<Record<Missed, number>>;
};
export type Failure =
	| "disk-access"
	| "keychain-denied"
	| "keychain-missing"
	| "keychain-unavailable"
	| "unreadable";
export type Listed = { sites: SiteRow[] } | { failure: Failure };
export type Brought = { sites: BroughtSite[] } | { failure: Failure };

/** This app could not ask the Keychain at all; nobody refused. */
export class KeychainUnavailable extends Error {}

type Cookies = Pick<Electron.Cookies, "get" | "set" | "remove" | "flushStore">;

export type ImportHost = {
	home: string;
	/** Where the names of imported sites are kept, for Remove. */
	record: string;
	/** The Default tab profile. */
	cookies: () => Cookies;
	readKey: (service: string, account: string) => Promise<string | null>;
};

export function signInImport(host: ImportHost) {
	function imported(): string[] {
		try {
			const saved: unknown = JSON.parse(readFileSync(host.record, "utf8"));
			return Array.isArray(saved)
				? saved.filter((site): site is string => typeof site === "string")
				: [];
		} catch {
			return [];
		}
	}

	function remember(sites: string[]) {
		if (!sites.length) return rmSync(host.record, { force: true });
		const part = `${host.record}.part`;
		writeFileSync(part, JSON.stringify(sites), { mode: 0o600 });
		renameSync(part, host.record);
	}

	/** Names are matched against a fresh listing, never used as paths. */
	function open(
		choice: Choice,
	): { source: Source; store: CookieStore } | { failure: Failure } {
		const source = SOURCES.find((one) => one.id === choice.source);
		const profile =
			source &&
			listProfiles(source, host.home).find(
				(one) => one.directory === choice.profile,
			);
		const file = profile && cookieFile(source, host.home, profile.directory);
		// Safari's file can be out of sight until Full Disk Access is given.
		if (source?.engine === "safari" && !file) return { failure: "disk-access" };
		if (!source || !file) return { failure: "unreadable" };
		try {
			return { source, store: readCookies(source.engine, file) };
		} catch (error) {
			return {
				failure:
					error instanceof NeedsDiskAccess ? "disk-access" : "unreadable",
			};
		}
	}

	return {
		imported,
		browsers: (): BrowserChoice[] =>
			installedSources(host.home).map((source) => ({
				id: source.id,
				name: source.name,
				keychain: source.engine === "chromium",
				profiles: listProfiles(source, host.home),
			})),

		/** Counts per site. Reads no key, so macOS asks nothing yet. */
		sites(choice: Choice): Listed {
			const opened = open(choice);
			if ("failure" in opened) return opened;
			const bySite = new Map<string, { count: number; hosts: Set<string> }>();
			for (const cookie of opened.store.cookies) {
				const site = siteOf(cookie.host);
				const row = bySite.get(site) ?? { count: 0, hosts: new Set() };
				row.count++;
				row.hosts.add(cookie.host);
				bySite.set(site, row);
			}
			return {
				sites: [...bySite]
					.map(([site, { count, hosts }]) => ({
						site,
						cookies: count,
						sensitive: sensitive(site, hosts),
					}))
					.sort((a, b) => a.site.localeCompare(b.site)),
			};
		},

		/** Copies the picked sites, and only those, into the Default profile. */
		async bring(choice: Choice, picked: string[]): Promise<Brought> {
			const opened = open(choice);
			if ("failure" in opened) return opened;
			const { source, store } = opened;
			const wanted = new Set(picked);
			const cookies = store.cookies.filter((cookie) =>
				wanted.has(siteOf(cookie.host)),
			);
			let key: Buffer | undefined;
			if (cookies.some((cookie) => cookie.encrypted)) {
				let secret: string | null;
				try {
					secret = await host.readKey(
						source.keychain!.service,
						source.keychain!.account,
					);
				} catch (error) {
					return {
						failure:
							error instanceof KeychainUnavailable
								? "keychain-unavailable"
								: "keychain-denied",
					};
				}
				if (!secret) return { failure: "keychain-missing" };
				key = chromiumKey(secret);
			}
			const results = new Map<string, BroughtSite>();
			const target = host.cookies();
			const now = Date.now() / 1000;
			const before = imported();
			// Recorded first: a write that fails later must still be removable.
			remember([
				...new Set([...before, ...cookies.map((c) => siteOf(c.host))]),
			]);
			for (const cookie of cookies) {
				const site = siteOf(cookie.host);
				let result = results.get(site);
				if (!result) {
					result = { site, brought: 0, ending: 0, missed: {} };
					results.set(site, result);
				}
				const missed = await write(target, cookie, key, store.version, now);
				if (missed) result.missed[missed] = (result.missed[missed] ?? 0) + 1;
				else {
					result.brought++;
					if (cookie.expires === undefined) result.ending++;
				}
			}
			// Cookie writes settle in memory; on disk before they are reported.
			await target.flushStore();
			const sites = [...results.values()];
			remember([
				...new Set([
					...before,
					...sites.filter((one) => one.brought).map((one) => one.site),
				]),
			]);
			return { sites };
		},

		/**
		 * Signs the Default profile out of every imported site, including what
		 * the site added since. Returns how many sites.
		 */
		async remove(): Promise<number> {
			const sites = new Set(imported());
			const target = host.cookies();
			for (const cookie of await target.get({})) {
				const bare = bareHost(cookie.domain ?? "");
				if (!sites.has(siteOf(bare))) continue;
				await target.remove(
					`${cookie.secure ? "https" : "http"}://${bare.includes(":") ? `[${bare}]` : bare}${cookie.path}`,
					cookie.name,
				);
			}
			await target.flushStore();
			remember([]);
			return sites.size;
		},

		/** The person cleared the profile's cookies another way. */
		forget: () => remember([]),
	};
}

/** Why the cookie did not come over, or nothing when it did. */
async function write(
	target: Cookies,
	cookie: StoredCookie,
	key: Buffer | undefined,
	version: number,
	now: number,
): Promise<Missed | undefined> {
	if (cookie.apart) return "apart";
	if (cookie.expires !== undefined && cookie.expires <= now) return "expired";
	const value = decrypt(cookie, key!, version);
	if (value === undefined) return "unreadable";
	const bare = bareHost(cookie.host);
	try {
		await target.set({
			url: `${cookie.secure ? "https" : "http"}://${bare.includes(":") ? `[${bare}]` : bare}${cookie.path}`,
			name: cookie.name,
			value,
			// Electron widens a given domain, so a host-only cookie gets none.
			...(cookie.host.startsWith(".") ? { domain: cookie.host } : {}),
			path: cookie.path,
			secure: cookie.secure,
			httpOnly: cookie.httpOnly,
			sameSite: cookie.sameSite,
			...(cookie.expires === undefined
				? {}
				: { expirationDate: cookie.expires }),
		});
	} catch {
		// The error can repeat the cookie, so it is not kept or logged.
		return "refused";
	}
}

export type SignInImport = ReturnType<typeof signInImport>;
