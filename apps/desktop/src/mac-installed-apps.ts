import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import type { DiscoveredApps, InstalledApps } from "./mac-commands";
import { requestedDestination } from "./mac-control";

const FOLDERS = [
	"/Applications",
	"/System/Applications",
	"/System/Cryptexes/App/System/Applications",
	"/System/Library/CoreServices",
	join(homedir(), "Applications"),
];

export type InstalledApp = {
	name: string;
	path: string;
	bundle: string;
	/** Other names that only this app goes by. */
	spoken?: string[];
	/** Other apps' names in the request that begin with one of this app's. */
	longer?: string[];
};
const run = promisify(execFile);
const key = (name: string) => name.normalize("NFC").toLowerCase();

type Plist = Record<string, unknown>;
const record = (value: unknown): Plist =>
	value && typeof value === "object" ? (value as Plist) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Reads a property list without loading anything of the app. */
async function plist(file: string, ...how: string[]): Promise<Plist> {
	const out = await run(
		"/usr/bin/plutil",
		[...(how.length ? how : ["-convert"]), "json", "-o", "-", file],
		{ timeout: 1500, maxBuffer: 1 << 22 },
	).catch(() => undefined);
	try {
		return record(JSON.parse(out?.stdout ?? ""));
	} catch {
		return {};
	}
}

/** The languages of the spoken commands and of this Mac. */
function languages() {
	const own = Intl.DateTimeFormat().resolvedOptions().locale;
	return [...new Set(["en", "de", own.replace("-", "_"), own.split("-")[0]!])];
}
const OLD_FOLDERS: Record<string, string> = { en: "English", de: "German" };

/** The names an app gives itself, and what it declares it can open. */
async function describe(path: string) {
	const contents = join(path, "Contents");
	const resources = join(contents, "Resources");
	const info = await plist(join(contents, "Info.plist"));
	const table = join(resources, "InfoPlist.loctable");
	const translated = await Promise.all(
		languages().map(async (language) => {
			const found: Plist[] = [];
			if (await stat(table).catch(() => undefined))
				found.push(await plist(table, "-extract", language));
			for (const folder of [language, OLD_FOLDERS[language]]) {
				if (!folder) continue;
				const strings = join(resources, folder + ".lproj", "InfoPlist.strings");
				if (await stat(strings).catch(() => undefined))
					found.push(await plist(strings));
			}
			return found;
		}),
	);
	const names = [info, ...translated.flat()].flatMap((entry) =>
		[entry.CFBundleDisplayName, entry.CFBundleName].flatMap((name) =>
			typeof name === "string"
				? [
						name
							.replace(/\p{Cf}/gu, "")
							.normalize("NFC")
							.trim(),
					]
				: [],
		),
	);
	const schemes = new Set(
		list(info.CFBundleURLTypes).flatMap((type) =>
			list(record(type).CFBundleURLSchemes),
		),
	);
	const bundle = info.CFBundleIdentifier;
	return {
		names: names.filter(Boolean),
		browser:
			schemes.has("http") && schemes.has("https") && typeof bundle === "string"
				? bundle
				: undefined,
		editor: list(info.CFBundleDocumentTypes).some((type) => {
			const entry = record(type);
			return (
				entry.CFBundleTypeRole === "Editor" &&
				list(entry.LSItemContentTypes).includes("public.plain-text")
			);
		}),
	};
}

/** Never construct a path from model text. Index app folders, including
 * vendor subfolders, without following symlinks or entering app packages. */
export async function installedMacApps(folders = FOLDERS) {
	const paths = new Map<string, { name: string; path: string } | null>();
	async function scan(folder: string, depth: number): Promise<void> {
		const entries = await readdir(folder, { withFileTypes: true }).catch(
			() => [],
		);
		for (const entry of entries) {
			if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
			if (
				folder === "/System/Library/CoreServices" &&
				entry.name !== "Finder.app"
			)
				continue;
			const path = join(folder, entry.name);
			if (!entry.name.endsWith(".app")) {
				if (depth && !entry.name.includes(".")) await scan(path, depth - 1);
				continue;
			}
			const name = entry.name.slice(0, -4).normalize("NFC");
			const id = key(name);
			paths.set(id, paths.has(id) ? null : { name, path });
		}
	}
	await Promise.all(folders.map((folder) => scan(folder, 2)));
	const apps = Array.from(paths.values()).flatMap((app) => (app ? [app] : []));
	const described: Awaited<ReturnType<typeof describe>>[] = [];
	let next = 0;
	await Promise.all(
		Array.from({ length: 8 }, async () => {
			while (next < apps.length) {
				const index = next++;
				described[index] = await describe(apps[index]!.path);
			}
		}),
	);
	/** The apps that go by a name, by that name. */
	const claimed = new Map<string, Set<string>>();
	apps.forEach((app, index) => {
		for (const name of described[index]!.names) {
			const id = key(name);
			claimed.set(id, (claimed.get(id) ?? new Set()).add(key(app.name)));
		}
	});
	const discovered = {
		spoken: {} as Record<string, string[]>,
		browsers: [] as Array<{ name: string; bundle: string }>,
		editors: [] as string[],
	} satisfies DiscoveredApps;
	apps.forEach((app, index) => {
		const { names, browser, editor } = described[index]!;
		// An installed name wins over what another app calls itself.
		const other = [...new Set(names)].filter((name) => !paths.has(key(name)));
		if (other.length)
			Object.defineProperty(discovered.spoken, app.name, {
				value: other,
				enumerable: true,
			});
		if (browser) discovered.browsers.push({ name: app.name, bundle: browser });
		if (editor) discovered.editors.push(app.name);
	});
	/** The installed name's key for any name that means one app only. */
	const identify = (name: string) => {
		const id = key(name);
		if (paths.has(id)) return id;
		const owners = claimed.get(id);
		return owners?.size === 1 ? [...owners][0] : undefined;
	};
	const names: InstalledApps = Object.assign(
		apps.map((app) => app.name),
		{ discovered },
	);
	return {
		names,
		async resolve(
			name: string,
			task: string,
		): Promise<InstalledApp | undefined> {
			const id = identify(name);
			const app = id && paths.get(id);
			if (!app) return;
			const spoken = (
				Object.hasOwn(discovered.spoken, app.name)
					? discovered.spoken[app.name]!
					: []
			).filter((other) => identify(other) === id);
			const words = key(task).replace(/\s+/gu, " ");
			const own = [id, ...spoken.map(key)];
			const longer = [...new Set([...paths.keys(), ...claimed.keys()])].filter(
				(other) =>
					!own.includes(other) &&
					own.some((short) => other.startsWith(short + " ")) &&
					words.includes(other),
			);
			// Read only the chosen bundle, without launching or loading its executable.
			const info = await run(
				"/usr/bin/plutil",
				[
					"-extract",
					"CFBundleIdentifier",
					"raw",
					"-o",
					"-",
					join(app.path, "Contents", "Info.plist"),
				],
				{ timeout: 1500 },
			).catch(() => undefined);
			const bundle = info?.stdout.trim();
			if (!bundle || !/^[a-z0-9][a-z0-9._-]+$/i.test(bundle)) return;
			if (
				/terminal|iterm|password|settings|systempreferences|keychain|schlüsselbund|script\s*editor|warp|ghostty|tedix/i.test(
					[app.name, ...spoken, bundle].join(" "),
				)
			)
				return;
			const found: InstalledApp = {
				...app,
				bundle,
				...(spoken.length ? { spoken } : {}),
				...(longer.length ? { longer } : {}),
			};
			// A proposal for a shorter name cannot borrow permission from a longer
			// one: beside it, the request must itself ask for this app.
			if (
				longer.length &&
				!requestedDestination(found, task, false, false, true)
			)
				return;
			return found;
		},
	};
}
