import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";
import { personBrowserUrl } from "./browser-surface";

export type RecentAddress = { url: string; title: string };

const MAX_ADDRESSES = 50;
const MAX_URL_CHARS = 2_048;

function addressList(filename: string, limit?: number) {
	const file = () => join(app.getPath("userData"), filename);
	const listeners = new Set<() => void>();
	function read(): RecentAddress[] {
		try {
			const saved: unknown = JSON.parse(readFileSync(file(), "utf8"));
			if (!Array.isArray(saved)) return [];
			return saved
				.flatMap((entry: Partial<RecentAddress> | null) =>
					typeof entry?.url === "string" && personBrowserUrl(entry.url)
						? [
								{
									url: entry.url,
									title: String(entry.title ?? "").slice(0, 160),
								},
							]
						: [],
				)
				.slice(0, limit);
		} catch {
			// None saved yet, or a damaged file: start again.
			return [];
		}
	}

	let entries: RecentAddress[] | undefined;
	const list = () => (entries ??= read());

	function save(next: RecentAddress[]) {
		entries = next;
		for (const changed of listeners) changed();
		try {
			// Addresses can hold private paths, so only this Mac user can read them.
			const part = `${file()}.part`;
			writeFileSync(part, JSON.stringify(next), { mode: 0o600 });
			renameSync(part, file());
		} catch {
			// They still work until Tedix quits.
		}
	}

	return {
		subscribe(changed: () => void) {
			listeners.add(changed);
			return () => listeners.delete(changed);
		},
		list,
		add(url: string, title: string, previous = url) {
			if (url.length > MAX_URL_CHARS || !personBrowserUrl(url)) return false;
			save(
				[
					{ url, title: title.trim().slice(0, 160) },
					...list().filter(
						(entry) => entry.url !== url && entry.url !== previous,
					),
				].slice(0, limit),
			);
			return true;
		},
		remove(url: string) {
			save(list().filter((entry) => entry.url !== url));
		},
		clear() {
			entries = [];
			rmSync(file(), { force: true });
		},
	};
}
// Only Default tabs use these lists. Clearing history never removes bookmarks.
export const recentAddresses = addressList(
	"browser-recent-addresses.json",
	MAX_ADDRESSES,
);
export const bookmarks = addressList("browser-bookmarks.json");
export type RecentAddresses = typeof recentAddresses;
