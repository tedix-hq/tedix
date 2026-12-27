import { platformDomainForEnvironment } from "@tedix/tenant-directory";
import { decodeUnverifiedJwtClaims, serializeCookie } from "./web";

export function readCookieValues(
	cookieHeader: string | null,
	name: string,
): string[] {
	if (!cookieHeader) return [];
	const values = cookieHeader
		.split(";")
		.map((part) => part.trim())
		.filter((part) => part.startsWith(`${name}=`))
		.map((part) => {
			const encoded = part.slice(name.length + 1);
			try {
				return decodeURIComponent(encoded);
			} catch {
				return encoded;
			}
		});
	return values;
}

/**
 * Resolve exactly one host-only product session. A missing, empty, or repeated
 * cookie fails closed; generic Descope cookies are never product credentials.
 */
export function resolveProductSession(
	cookieHeader: string | null,
	productCookie: string,
): string | null {
	const productSessions = readCookieValues(cookieHeader, productCookie);
	if (productSessions.length !== 1 || !productSessions[0]) return null;
	return productSessions[0];
}

/**
 * Translate the selected host-only product session into the canonical DS name
 * only inside a Worker request. Browser JavaScript never receives the token,
 * and client-supplied generic/product duplicates are removed before forwarding.
 */
export function canonicalizeProductSessionCookieHeader(
	cookieHeader: string | null,
	productCookie: string,
): string | null {
	const session = resolveProductSession(cookieHeader, productCookie);
	if (!session) return null;
	const retained = (cookieHeader ?? "")
		.split(";")
		.map((part) => part.trim())
		.filter(Boolean)
		.filter((part) => {
			const name = part.split("=", 1)[0];
			return name !== "DS" && name !== productCookie;
		});
	retained.push(`DS=${encodeURIComponent(session)}`);
	return retained.join("; ");
}

export function secureCookie(
	name: string,
	value: string,
	maxAge: number,
): string {
	return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${Math.max(0, Math.floor(maxAge))}; Secure; HttpOnly; SameSite=Lax`;
}

export function expireCookie(name: string): string {
	return `${name}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; SameSite=Lax`;
}

/** When this browser last signed out of Tedix OS, in Unix seconds. */
export const SIGNED_OUT_COOKIE = "__Secure-tedix-signed-out";

/**
 * Each OS host keeps its own host-only session, and no other host can delete
 * it. The auth host therefore leaves the sign-out time where every platform
 * host can read it; {@link dropSignedOutSessions} does the rest. The value
 * grants nothing: it can only end sessions.
 */
export function signedOutCookie(now: number, maxAge: number): string {
	return serializeCookie(SIGNED_OUT_COOKIE, String(now), {
		domain: platformDomainForEnvironment("production"),
		httpOnly: true,
		maxAge,
		path: "/",
		sameSite: "Lax",
		secure: true,
	});
}

/**
 * Remove the named product sessions that were issued before this browser
 * signed out. A session without a readable issue time counts as older. Times
 * in the future are ignored so a wrong value cannot block signing in again.
 */
export function dropSignedOutSessions(
	cookieHeader: string | null,
	productCookies: readonly string[],
	now = Math.floor(Date.now() / 1000),
): string | null {
	const signedOutAt = Math.max(
		0,
		...readCookieValues(cookieHeader, SIGNED_OUT_COOKIE)
			.map(Number)
			.filter((value) => Number.isInteger(value) && value <= now),
	);
	if (!cookieHeader || !signedOutAt) return cookieHeader;
	return cookieHeader
		.split(";")
		.map((part) => part.trim())
		.filter((part) => {
			const name = part.split("=", 1)[0]!;
			if (!productCookies.includes(name)) return true;
			return readCookieValues(part, name).every((session) => {
				const issuedAt = decodeUnverifiedJwtClaims(session)?.iat;
				return typeof issuedAt === "number" && issuedAt >= signedOutAt;
			});
		})
		.join("; ");
}
