/**
 * Reads another browser's cookie file: listing needs no key, and only the
 * sites the person picks are ever decrypted. Adapted from MIT code; see
 * THIRD_PARTY_NOTICES.md. Errors carry no file content.
 */
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Engine } from "./sign-in-sources";

export type StoredCookie = {
	/** As stored: a leading dot means the site's subdomains get it too. */
	host: string;
	name: string;
	path: string;
	secure: boolean;
	httpOnly: boolean;
	/** Unix seconds; absent for a cookie that ends with the browser. */
	expires?: number;
	sameSite: "unspecified" | "no_restriction" | "lax" | "strict";
	/** Kept apart by the browser (container or partition); Tedix cannot. */
	apart?: boolean;
	value?: string;
	encrypted?: Uint8Array;
};

export type CookieStore = {
	cookies: StoredCookie[];
	/** Chromium's schema version, which decides how a value is bound. */
	version: number;
};

/** Safari keeps cookies from everything but Full Disk Access. */
export class NeedsDiskAccess extends Error {}

const SAME_SITE = ["no_restriction", "lax", "strict"] as const;
/** Chromium counts microseconds from 1601. */
const WEBKIT_EPOCH = 11_644_473_600;
/** Safari counts seconds from 2001. */
const APPLE_EPOCH = 978_307_200;

function query<T>(file: string, run: (db: DatabaseSync) => T): T {
	const read = (path: string, readOnly: boolean) => {
		const db = new DatabaseSync(path, { readOnly, timeout: 500 });
		try {
			return run(db);
		} finally {
			db.close();
		}
	};
	try {
		return read(file, true);
	} catch (error) {
		// Firefox locks its file for as long as it runs. SQLITE_BUSY is 5.
		if ((error as { errcode?: number }).errcode !== 5) throw error;
	}
	// A copy only this person can open, gone again before this returns.
	const folder = mkdtempSync(join(tmpdir(), "tedix-sign-ins-"));
	try {
		const copy = join(folder, "cookies");
		copyFileSync(file, copy);
		// The newest cookies are in the log beside the file.
		if (existsSync(`${file}-wal`)) copyFileSync(`${file}-wal`, `${copy}-wal`);
		return read(copy, false);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}

type Row = Record<string, unknown>;

function readChromium(file: string): CookieStore {
	return query(file, (db) => {
		// A damaged jar is emptied by Chromium and rebuilt on its next write.
		if (
			!db
				.prepare(
					"select 1 from sqlite_master where type = 'table' and name = 'cookies'",
				)
				.get()
		)
			return { cookies: [], version: 0 };
		const meta = db
			.prepare("select value from meta where key = 'version'")
			.get() as Row | undefined;
		const version = Number(meta?.value ?? 0);
		const rows = db
			.prepare(
				`select host_key, name, value, encrypted_value, path,
					expires_utc / 1000000 as expires, is_secure, is_httponly, samesite,
					${version >= 15 ? "top_frame_site_key" : "''"} as apart from cookies`,
			)
			.all() as Row[];
		return {
			version,
			cookies: rows.map((row): StoredCookie => {
				const encrypted = row.encrypted_value as Uint8Array;
				const expires = Number(row.expires);
				return {
					host: String(row.host_key),
					name: String(row.name),
					path: String(row.path),
					secure: row.is_secure === 1,
					httpOnly: row.is_httponly === 1,
					expires: expires > 0 ? expires - WEBKIT_EPOCH : undefined,
					// Guessing "none" would widen where an unmarked cookie goes.
					sameSite: SAME_SITE[Number(row.samesite)] ?? "unspecified",
					apart: row.apart !== "",
					...(encrypted?.length ? { encrypted } : { value: String(row.value) }),
				};
			}),
		};
	});
}

function readFirefox(file: string): CookieStore {
	return query(file, (db) => {
		const version = Number(
			(db.prepare("pragma user_version").get() as Row).user_version,
		);
		// Schemas 10–14 stored Lax for unmarked cookies and kept the real value.
		const raw = version >= 10 && version <= 14 ? "rawSameSite" : "null";
		const rows = db
			.prepare(
				`select host, name, value, path, expiry, isSecure, isHttpOnly, sameSite,
					${raw} as rawSameSite, originAttributes from moz_cookies`,
			)
			.all() as Row[];
		return {
			version,
			cookies: rows.map((row): StoredCookie => {
				const expiry = Number(row.expiry);
				const unmarked = row.sameSite === 1 && row.rawSameSite === 0;
				return {
					host: String(row.host),
					name: String(row.name),
					value: String(row.value),
					path: String(row.path),
					secure: row.isSecure === 1,
					httpOnly: row.isHttpOnly === 1,
					expires:
						expiry <= 0
							? undefined
							: version >= 16
								? Math.floor(expiry / 1000)
								: expiry,
					sameSite:
						row.sameSite === null || unmarked
							? "unspecified"
							: (SAME_SITE[Number(row.sameSite)] ?? "unspecified"),
					apart: Boolean(row.originAttributes),
				};
			}),
		};
	});
}

const broken = () => new Error("Not a Safari cookie file");

export function parseBinaryCookies(buffer: Buffer): StoredCookie[] {
	if (buffer.length < 8 || buffer.toString("latin1", 0, 4) !== "cook")
		throw broken();
	const pageCount = buffer.readUInt32BE(4);
	if (8 + pageCount * 4 > buffer.length) throw broken();
	const cookies: StoredCookie[] = [];
	let start = 8 + pageCount * 4;
	for (let p = 0; p < pageCount; p++) {
		const size = buffer.readUInt32BE(8 + p * 4);
		// subarray clamps silently, so a short page is refused here.
		if (size < 12 || start + size > buffer.length) throw broken();
		const page = buffer.subarray(start, start + size);
		start += size;
		const count = page.readUInt32LE(4);
		if (12 + count * 4 > page.length) throw broken();
		for (let i = 0; i < count; i++) {
			const at = page.readUInt32LE(8 + i * 4);
			if (at < 12 + count * 4 || at + 56 > page.length) throw broken();
			const length = page.readUInt32LE(at);
			if (length < 56 || at + length > page.length) throw broken();
			const record = page.subarray(at, at + length);
			const text = (field: number) => {
				const from = record.readUInt32LE(field);
				if (from < 56 || from >= record.length) throw broken();
				const end = record.indexOf(0, from);
				return record.toString("utf8", from, end < 0 ? record.length : end);
			};
			const host = text(16);
			const name = text(20);
			if (!host || !name) continue;
			const flags = record.readUInt32LE(8);
			const expiry = record.readDoubleLE(40);
			cookies.push({
				host,
				name,
				path: text(24) || "/",
				value: text(28),
				secure: Boolean(flags & 0x1),
				httpOnly: Boolean(flags & 0x4),
				expires: expiry > 0 ? Math.floor(expiry) + APPLE_EPOCH : undefined,
				// Safari's SameSite flags are undocumented; "none" would widen.
				sameSite: "lax",
			});
		}
	}
	return cookies;
}

export function readCookies(engine: Engine, file: string): CookieStore {
	if (engine === "chromium") return readChromium(file);
	if (engine === "firefox") return readFirefox(file);
	let bytes: Buffer;
	try {
		bytes = readFileSync(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EPERM")
			throw new NeedsDiskAccess();
		throw error;
	}
	return { cookies: parseBinaryCookies(bytes), version: 0 };
}

/** The key Chromium on macOS derives from its Keychain secret. */
export const chromiumKey = (secret: string) =>
	pbkdf2Sync(secret, "saltysalt", 1003, 16, "sha1");

/** The value, or nothing when this key or this form cannot open it. */
export function decrypt(
	cookie: StoredCookie,
	key: Buffer,
	version: number,
): string | undefined {
	if (cookie.value !== undefined) return cookie.value;
	const bytes = Buffer.from(cookie.encrypted!);
	if (bytes.toString("latin1", 0, 3) !== "v10") return;
	try {
		const cipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
		let plain = Buffer.concat([
			cipher.update(bytes.subarray(3)),
			cipher.final(),
		]);
		// Chromium 127+ binds a value to its host with a hash in front.
		if (version >= 24) {
			const bound = createHash("sha256").update(cookie.host).digest();
			if (!plain.subarray(0, 32).equals(bound)) return;
			plain = plain.subarray(32);
		}
		return plain.toString("utf8");
	} catch {
		return;
	}
}
