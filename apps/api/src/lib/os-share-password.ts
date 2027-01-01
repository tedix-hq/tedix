/** Passwords on public file links: salted hashes only, and a limit on tries. */

import {
	releaseOsSharePasswordAttempt,
	reserveOsSharePasswordAttempt,
} from "@tedix/db/queries/os-share-password-attempts";
import { base64UrlEncode } from "@tedix/auth/utils";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { OsShareLinkRow } from "@tedix/db/schema/os-shares";
import {
	deriveHkdfHmacKey,
	hmacSha256,
	timingSafeEqual,
} from "@tedix/worker-kit/crypto";

/** The most PBKDF2 rounds Workers allows. */
const ITERATIONS = 100_000;
const SCHEME = "pbkdf2-sha256";
/** Tries that did not succeed, per 15 minutes. */
const TRIES_PER_VISITOR = 10;
const TRIES_PER_LINK = 100;
const TRY_WINDOW_MS = 15 * 60 * 1000;

/** Only an "Anyone with the link" link asks for its password. */
export function requiresSharePassword(
	link: Pick<OsShareLinkRow, "access" | "passwordHash">,
): boolean {
	return link.access === "anyone_with_link" && Boolean(link.passwordHash);
}

function toBase64(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes));
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

async function derive(
	password: string,
	salt: Uint8Array<ArrayBuffer>,
	iterations: number,
): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(password.normalize("NFC")),
		"PBKDF2",
		false,
		["deriveBits"],
	);
	const bits = await crypto.subtle.deriveBits(
		{ name: "PBKDF2", hash: "SHA-256", salt, iterations },
		key,
		256,
	);
	return toBase64(new Uint8Array(bits));
}

export async function hashOsSharePassword(password: string): Promise<string> {
	const salt = crypto.getRandomValues(new Uint8Array(16));
	return [
		SCHEME,
		ITERATIONS,
		toBase64(salt),
		await derive(password, salt, ITERATIONS),
	].join("$");
}

async function matches(password: string, stored: string): Promise<boolean> {
	const [scheme, iterations, salt, hash] = stored.split("$");
	if (scheme !== SCHEME || !iterations || !salt || !hash) return false;
	return timingSafeEqual(
		await derive(password, fromBase64(salt), Number(iterations)),
		hash,
	);
}

export type SharePasswordAttempt = {
	password: string;
	ip: string;
	secretKey: string;
};

/** The visitor's address is only ever stored keyed and hashed. */
async function hashVisitor(secretKey: string, ip: string): Promise<string> {
	const key = await deriveHkdfHmacKey(
		secretKey,
		"tedix-os-share-password-visitor:v1",
	);
	return base64UrlEncode(await hmacSha256(key, ip));
}

export async function checkOsSharePassword(
	db: DbQueryClient,
	link: Pick<OsShareLinkRow, "id" | "passwordHash">,
	attempt: SharePasswordAttempt,
): Promise<"ok" | "wrong" | "limited"> {
	const now = Date.now();
	const id = crypto.randomUUID();
	const reserved = await reserveOsSharePasswordAttempt(db, {
		id,
		shareLinkId: link.id,
		ipHash: await hashVisitor(attempt.secretKey, attempt.ip),
		createdAt: new Date(now).toISOString(),
		windowStart: new Date(now - TRY_WINDOW_MS).toISOString(),
		perVisitor: TRIES_PER_VISITOR,
		perLink: TRIES_PER_LINK,
	});
	if (!reserved) return "limited";
	if (!(await matches(attempt.password, link.passwordHash ?? "")))
		return "wrong";
	await releaseOsSharePasswordAttempt(db, id);
	return "ok";
}
