import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { BrowserChat } from "@tedix/api-contract/schemas/machine-tool-inputs";

type Permission = {
	id: string;
	person: string;
	organization: string;
	workspaceId?: string;
	sharedOnly?: boolean;
	tedi: string;
	name: string;
	origin: string;
	/**
	 * Every step of the tedi on the site. Permissions saved before this was
	 * written down covered reading and scrolling only, and count for nothing.
	 */
	covers?: "actions";
};

const sensitive = [
	"paypal.com",
	"stripe.com",
	"chase.com",
	"bankofamerica.com",
	"wellsfargo.com",
	"deutsche-bank.de",
	"sparkasse.de",
	"n26.com",
	"revolut.com",
	"mail.google.com",
	"gmail.com",
	"mail.yahoo.com",
	"outlook.com",
	"outlook.live.com",
	"outlook.office.com",
	"proton.me",
	"icloud.com",
	"1password.com",
	"lastpass.com",
	"bitwarden.com",
	"passwords.google.com",
	"accounts.google.com",
	"tedix.dev",
];
/** Whether the person can allow a tedi here for good; a bank or mail asks each time. */
export function rememberable(origin: string) {
	const url = URL.parse(origin);
	if (!url || url.protocol !== "https:" || url.origin !== origin) return false;
	const host = url.hostname.replace(/\.$/, "");
	return (
		!sensitive.some((site) => host === site || host.endsWith("." + site)) &&
		!/(^|[.-])(bank|banking|mail|webmail|passwords|checkout|payments)([.-]|$)/.test(
			host,
		)
	);
}

export class BrowserPermissions {
	private listeners = new Set<(id: string) => void>();
	constructor(private file: () => string) {}
	private read(): Permission[] {
		const path = this.file();
		if (!existsSync(path)) return [];
		const rows: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (
			!Array.isArray(rows) ||
			!rows.every(
				(row) =>
					row &&
					["id", "person", "organization", "tedi", "name", "origin"].every(
						(k) => typeof row[k] === "string" && row[k],
					),
			)
		)
			throw new Error("Cannot read saved browser permissions.");
		return rows;
	}
	private write(rows: Permission[]) {
		const path = this.file(),
			tmp = path + "." + randomUUID();
		writeFileSync(tmp, JSON.stringify(rows), { mode: 0o600, flag: "wx" });
		renameSync(tmp, path);
	}
	list(person: string) {
		return this.read().flatMap(({ person: owner, covers, id, name, origin }) =>
			owner === person && covers ? [{ id, name, origin, covers }] : [],
		);
	}
	/** Drops a permission for reading only. Says whether there was one. */
	dropReadingOnly(person: string, chat: BrowserChat, origin: string) {
		const rows = this.read();
		const kept = rows.filter(
			(row) => row.covers || !this.matches(row, person, chat, origin),
		);
		if (kept.length === rows.length) return false;
		this.write(kept);
		return true;
	}
	private matches(
		row: Permission,
		person: string,
		chat: BrowserChat,
		origin: string,
	) {
		return (
			row.person === person &&
			row.organization === chat.organization &&
			row.workspaceId === chat.workspaceId &&
			row.sharedOnly === chat.sharedOnly &&
			row.tedi === chat.tedi.id &&
			row.origin === origin
		);
	}
	find(person: string, chat: BrowserChat, origin: string) {
		if (!person || !rememberable(origin)) return;
		return this.read().find(
			(row) => row.covers && this.matches(row, person, chat, origin),
		)?.id;
	}
	save(person: string, chat: BrowserChat, origin: string) {
		if (!person || !rememberable(origin))
			throw new Error("This site needs permission each time.");
		const existing = this.find(person, chat, origin);
		if (existing) return existing;
		const id = randomUUID();
		this.write([
			...this.read(),
			{
				id,
				person,
				organization: chat.organization,
				workspaceId: chat.workspaceId,
				sharedOnly: chat.sharedOnly,
				tedi: chat.tedi.id,
				name: chat.tedi.name,
				origin,
				covers: "actions",
			},
		]);
		return id;
	}
	remove(person: string, id: string) {
		const rows = this.read(),
			kept = rows.filter((row) => row.person !== person || row.id !== id);
		if (kept.length === rows.length) return;
		this.write(kept);
		for (const stop of this.listeners) stop(id);
	}
	onRemove(stop: (id: string) => void) {
		this.listeners.add(stop);
		return () => this.listeners.delete(stop);
	}
}
