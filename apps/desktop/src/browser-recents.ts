import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";
import { personBrowserUrl } from "./browser-surface";

export type RecentAddress = { url: string; title: string };

const MAX_ADDRESSES = 50;
const MAX_URL_CHARS = 2_048;

const file = () =>
	join(app.getPath("userData"), "browser-recent-addresses.json");

function read(): RecentAddress[] {
	try {
		const saved: unknown = JSON.parse(readFileSync(file(), "utf8"));
		if (!Array.isArray(saved)) return [];
		return saved
			.flatMap((entry: Partial<RecentAddress> | null) =>
				typeof entry?.url === "string" && personBrowserUrl(entry.url)
					? [{ url: entry.url, title: String(entry.title ?? "").slice(0, 160) }]
					: [],
			)
			.slice(0, MAX_ADDRESSES);
	} catch {
		// None saved yet, or a damaged file: start again.
		return [];
	}
}

let entries: RecentAddress[] | undefined;
const list = () => (entries ??= read());

function save(next: RecentAddress[]) {
	entries = next;
	try {
		// Addresses can hold private paths, so only this Mac user can read them.
		const part = `${file()}.part`;
		writeFileSync(part, JSON.stringify(next), { mode: 0o600 });
		renameSync(part, file());
	} catch {
		// They still work until Tedix quits.
	}
}

/**
 * The addresses a person opened from the address bar in the profile that keeps
 * sign-ins, newest first. A private tab never gets this.
 */
export const recentAddresses = {
	list,
	add(url: string, title: string) {
		if (url.length > MAX_URL_CHARS) return;
		save(
			[
				{ url, title: title.trim().slice(0, 160) },
				...list().filter((entry) => entry.url !== url),
			].slice(0, MAX_ADDRESSES),
		);
	},
	remove(url: string) {
		save(list().filter((entry) => entry.url !== url));
	},
	clear() {
		entries = [];
		rmSync(file(), { force: true });
	},
};
export type RecentAddresses = typeof recentAddresses;
