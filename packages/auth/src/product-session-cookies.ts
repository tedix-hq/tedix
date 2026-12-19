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
