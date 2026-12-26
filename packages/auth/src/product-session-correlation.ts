import { readCookieValues, secureCookie } from "./product-session-cookies";
import type {
	SessionBrokerCustomHost,
	SessionBrokerOperation,
} from "./session-broker";
import { base64UrlDecode, base64UrlEncode } from "./utils";

export interface ProductSessionCorrelation {
	customHost?: SessionBrokerCustomHost;
	expiresAt: number;
	intentId: string;
	operation: SessionBrokerOperation;
	redirectPath: string;
	/** A failed attempt returns to `redirectPath` instead of the login page. */
	silent?: true;
	state: string;
	targetOrigin: string;
	tenantId: string | null;
	version: 1;
}

// Correlation must survive the broker's one bounded interactive login pause.
// It is host-only, HttpOnly, state-bound, and still expires with the intent.
const CORRELATION_MAX_AGE_SECONDS = 10 * 60;

export function randomState(): string {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	return base64UrlEncode(bytes);
}

export async function stateHash(state: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(state),
	);
	return `sha256-${base64UrlEncode(new Uint8Array(digest))}`;
}

export function correlationCookie(
	name: string,
	correlation: ProductSessionCorrelation,
): string {
	const value = base64UrlEncode(
		new TextEncoder().encode(JSON.stringify(correlation)),
	);
	const maxAge = Math.min(
		CORRELATION_MAX_AGE_SECONDS,
		Math.max(1, correlation.expiresAt - Math.floor(Date.now() / 1000)),
	);
	return secureCookie(name, value, maxAge);
}

export function parseCorrelation(
	cookieHeader: string | null,
	name: string,
	now = Math.floor(Date.now() / 1000),
): ProductSessionCorrelation | null {
	const values = readCookieValues(cookieHeader, name);
	if (values.length !== 1) return null;
	const bytes = base64UrlDecode(values[0]!);
	if (!bytes) return null;
	try {
		const value = JSON.parse(
			new TextDecoder().decode(bytes),
		) as Partial<ProductSessionCorrelation>;
		if (
			value.version !== 1 ||
			typeof value.intentId !== "string" ||
			value.intentId.length < 22 ||
			typeof value.state !== "string" ||
			value.state.length < 22 ||
			(value.operation !== "issue_session" &&
				value.operation !== "resume_session" &&
				value.operation !== "logout") ||
			typeof value.redirectPath !== "string" ||
			(value.silent !== undefined && value.silent !== true) ||
			typeof value.targetOrigin !== "string" ||
			(value.tenantId !== null && typeof value.tenantId !== "string") ||
			typeof value.expiresAt !== "number" ||
			!Number.isInteger(value.expiresAt) ||
			value.expiresAt <= now
		) {
			return null;
		}
		return value as ProductSessionCorrelation;
	} catch {
		return null;
	}
}
