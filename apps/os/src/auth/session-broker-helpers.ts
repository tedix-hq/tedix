import { PRODUCT_SESSION_BROKER_POLICIES } from "@tedix/auth/mount-session-broker";

export const OS_BROKER_SESSION_COOKIE =
	PRODUCT_SESSION_BROKER_POLICIES.os.productCookie;
export const CLI_BROKER_SESSION_COOKIE =
	PRODUCT_SESSION_BROKER_POLICIES.cli.productCookie;
export const CLI_BROKER_CORRELATION_COOKIE =
	PRODUCT_SESSION_BROKER_POLICIES.cli.correlationCookie;

export function redirectPath(value: string | null, origin: string): string {
	if (
		!value?.startsWith("/") ||
		value.startsWith("//") ||
		value.includes("\\")
	) {
		return "/";
	}
	try {
		const parsed = new URL(value, origin);
		// "/.//evil.example" normalises to a `//host` path; never return one.
		return parsed.origin === origin &&
			!parsed.hash &&
			!parsed.pathname.startsWith("//")
			? `${parsed.pathname}${parsed.search}`
			: "/";
	} catch {
		return "/";
	}
}

export function expireCookie(name: string): string {
	return `${name}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; SameSite=Lax`;
}

export function isOsRenewalCallback(request: Request): boolean {
	return (
		new URL(request.url).pathname ===
			PRODUCT_SESSION_BROKER_POLICIES.os.callbackPath &&
		request.headers.get("Sec-Fetch-Dest") === "iframe"
	);
}
