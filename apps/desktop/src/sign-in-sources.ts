/**
 * The browsers on this Mac whose sign-ins a person can bring over, and their
 * profiles. Adapted from MIT code; see
 * THIRD_PARTY_NOTICES.md.
 * Every function takes the home folder, so a test reads only profiles it made.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Engine = "chromium" | "firefox" | "safari";

export type Source = {
	id: string;
	name: string;
	engine: Engine;
	/** Under the home folder. */
	root: string[];
	/** The Keychain item holding a Chromium browser's cookie key. */
	keychain?: { service: string; account: string };
};

const support = (...parts: string[]) => [
	"Library",
	"Application Support",
	...parts,
];

const chromium = (
	id: string,
	name: string,
	folder: string[],
	keyName: string,
	service = `${keyName} Safe Storage`,
): Source => ({
	id,
	name,
	engine: "chromium",
	root: support(...folder),
	keychain: { service, account: keyName },
});

const SAFARI_CONTAINER = [
	"Library",
	"Containers",
	"com.apple.Safari",
	"Data",
	"Library",
];

export const SOURCES: readonly Source[] = [
	chromium("chrome", "Chrome", ["Google", "Chrome"], "Chrome"),
	chromium("edge", "Microsoft Edge", ["Microsoft Edge"], "Microsoft Edge"),
	chromium("brave", "Brave", ["BraveSoftware", "Brave-Browser"], "Brave"),
	chromium("arc", "Arc", ["Arc", "User Data"], "Arc"),
	chromium("vivaldi", "Vivaldi", ["Vivaldi"], "Vivaldi"),
	chromium("opera", "Opera", ["com.operasoftware.Opera"], "Opera"),
	chromium(
		"helium",
		"Helium",
		["net.imput.helium"],
		"Helium",
		"Helium Storage Key",
	),
	chromium("chromium", "Chromium", ["Chromium"], "Chromium"),
	{
		id: "safari",
		name: "Safari",
		engine: "safari",
		root: [...SAFARI_CONTAINER, "Cookies"],
	},
	{
		id: "firefox",
		name: "Firefox",
		engine: "firefox",
		root: support("Firefox"),
	},
	{ id: "zen", name: "Zen", engine: "firefox", root: support("zen") },
];

export type Profile = { directory: string; name: string };

const isFile = (path: string) => {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
};

const entries = (path: string) => {
	try {
		return readdirSync(path);
	} catch {
		return [];
	}
};

/** The profile's cookie file, or nothing when it has none. */
export function cookieFile(
	source: Source,
	home: string,
	directory: string,
): string | undefined {
	const root = join(home, ...source.root);
	const profile = isAbsolute(directory) ? directory : join(root, directory);
	const candidates =
		source.engine === "firefox"
			? [join(profile, "cookies.sqlite")]
			: source.engine === "safari"
				? [join(profile, "Cookies.binarycookies")]
				: // Chromium 96+ keeps the newer file; an upgrade leaves the old one.
					[join(profile, "Network", "Cookies"), join(profile, "Cookies")];
	return candidates.find(isFile);
}

/** Browser files are writable by any program, so a profile cannot leave its root. */
const safeName = (name: string) =>
	Boolean(name) &&
	name !== "." &&
	name !== ".." &&
	!/[\\/]/.test(name) &&
	!name.includes("\0");

function firefoxProfiles(root: string): Profile[] {
	let ini = "";
	try {
		ini = readFileSync(join(root, "profiles.ini"), "utf8");
	} catch {
		// Scanned below.
	}
	const found: Profile[] = [];
	for (const block of ini.split(/^(?=\[)/m)) {
		if (!/^\[Profile\d+\]/i.test(block)) continue;
		const field = (key: string) =>
			new RegExp(`^${key}=(.*)$`, "im").exec(block)?.[1]?.trim();
		const path = field("Path");
		if (!path || path.includes("\0")) continue;
		if (field("IsRelative") === "0") {
			if (isAbsolute(path))
				found.push({
					directory: normalize(path),
					name: field("Name") || path,
				});
			continue;
		}
		const inside = relative(root, resolve(root, path));
		if (
			isAbsolute(path) ||
			inside === ".." ||
			inside.startsWith(`..${sep}`) ||
			isAbsolute(inside)
		)
			continue;
		found.push({ directory: normalize(path), name: field("Name") || path });
	}
	return found;
}

function chromiumProfiles(root: string): Profile[] {
	try {
		const state = JSON.parse(readFileSync(join(root, "Local State"), "utf8"));
		const declared = Object.entries<{ name?: unknown }>(
			state?.profile?.info_cache ?? {},
		)
			.filter(([directory]) => safeName(directory))
			.map(([directory, info]) => ({
				directory,
				name:
					typeof info?.name === "string" && info.name.trim()
						? info.name.trim()
						: directory,
			}));
		if (declared.length) return declared;
	} catch {
		// Scanned below.
	}
	// Opera keeps its one profile in the folder itself.
	return [
		{ directory: ".", name: "Default" },
		...entries(root)
			.filter(safeName)
			.map((directory) => ({ directory, name: directory })),
	];
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function safariProfiles(root: string): Profile[] {
	const library = resolve(root, "..");
	let declared: Array<{ title: string | null; external_uuid: string }> = [];
	try {
		const tabs = new DatabaseSync(join(library, "Safari", "SafariTabs.db"), {
			readOnly: true,
		});
		try {
			declared = tabs
				.prepare(
					"select title, external_uuid from bookmarks where parent = 0 and type = 1 and subtype = 2 and deleted = 0 order by order_index",
				)
				.all() as typeof declared;
		} finally {
			tabs.close();
		}
	} catch {
		// Safari without profiles, or one this app may not read yet.
	}
	const main = declared.find((row) => row.external_uuid === "DefaultProfile");
	return [
		{ directory: ".", name: main?.title?.trim() || "Safari" },
		...declared
			.filter((row) => UUID.test(String(row.external_uuid)))
			.map((row) => ({
				directory: join(
					library,
					"WebKit",
					"WebsiteDataStore",
					row.external_uuid.toLowerCase(),
					"Cookies",
				),
				name: row.title?.trim() || row.external_uuid,
			})),
	];
}

/** The profiles of one browser that hold cookies. */
export function listProfiles(source: Source, home: string): Profile[] {
	const root = join(home, ...source.root);
	if (source.engine === "safari")
		return safariProfiles(root).filter((profile, index) =>
			// Without Full Disk Access the main jar can still be seen, not read.
			index ? cookieFile(source, home, profile.directory) : existsSync(root),
		);
	const listed =
		source.engine === "chromium"
			? chromiumProfiles(root)
			: (() => {
					const declared = firefoxProfiles(root).filter((profile) =>
						cookieFile(source, home, profile.directory),
					);
					return declared.length
						? declared
						: entries(join(root, "Profiles")).map((name) => ({
								directory: join("Profiles", name),
								name,
							}));
				})();
	return listed.filter((profile) =>
		cookieFile(source, home, profile.directory),
	);
}

/** Installed means a profile with cookies: installers leave empty folders. */
export function installedSources(home: string): Source[] {
	return SOURCES.filter((source) => listProfiles(source, home).length);
}

/** For a label only: looks for the browser's folder and opens nothing in it. */
export const hasChrome = (home: string) =>
	existsSync(join(home, ...support("Google", "Chrome")));
