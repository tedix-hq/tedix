import { decodeUnverifiedJwtClaims } from "@tedix/auth/web";

export function cookieValues(header: string | null, name: string): string[] {
	if (!header) return [];
	return header
		.split(";")
		.map((part) => part.trim().split("="))
		.filter(([candidate]) => candidate === name)
		.map(([, ...rest]) => {
			const encoded = rest.join("=");
			try {
				return decodeURIComponent(encoded);
			} catch {
				return encoded;
			}
		})
		.filter(Boolean);
}

export function distinctCookieValues(
	header: string | null,
	name: string,
): string[] {
	return [...new Set(cookieValues(header, name))];
}

export function cookieNames(header: string | null): string[] {
	if (!header) return [];
	return [
		...new Set(
			header
				.split(";")
				.map((part) => part.trim().split("=", 1)[0])
				.filter((name): name is string => Boolean(name)),
		),
	].sort();
}

export function decodeJwtClaims(token: string): {
	dct?: string;
	exp?: number;
	iat?: number;
	sub?: string;
} | null {
	return decodeUnverifiedJwtClaims(token);
}

/**
 * Pick the newest-issued token when every candidate belongs to one subject.
 * Descope invalidates an older refresh token the moment its successor is
 * used, so replaying anything but the newest risks family-wide reuse
 * revocation.
 */
function newestSameSubjectRefreshValue(values: string[]): string[] {
	const decoded = values.map((value, index) => ({
		claims: decodeJwtClaims(value),
		index,
		value,
	}));
	const subjects = new Set(decoded.map(({ claims }) => claims?.sub));
	if (subjects.size !== 1 || subjects.has(undefined)) return values;
	decoded.sort(
		(left, right) =>
			(right.claims?.iat ?? 0) - (left.claims?.iat ?? 0) ||
			(right.claims?.exp ?? 0) - (left.claims?.exp ?? 0) ||
			right.index - left.index,
	);
	return decoded[0] ? [decoded[0].value] : values;
}

/**
 * Resolve the authoritative refresh token from both cookie families.
 *
 * `TEDIX_DSR` is the broker's steady-state authority, but the broker also
 * leaves a Descope-readable `DSR` twin so authenticated Descope flows
 * (inbound-app consent, step-up) can hydrate via their own refresh call.
 * When such a flow rotates the family, the browser returns the stale broker
 * value alongside Descope's newer successor; a fresh signed session JWT
 * arbitrates when present, and otherwise a broker-owned candidate set that
 * agrees on one subject resolves to the newest issuance. Anything else
 * fails closed to central login.
 */
export function selectAuthoritativeRefreshValue(
	brokerValues: string[],
	descopeValues: string[],
	authenticatedSessionToken: string | undefined,
): string[] {
	const candidates = [...new Set([...brokerValues, ...descopeValues])];
	if (candidates.length <= 1) return candidates;
	if (authenticatedSessionToken) {
		return selectBootstrapRefreshValue(candidates, authenticatedSessionToken);
	}
	if (brokerValues.length > 0) {
		const resolved = newestSameSubjectRefreshValue(candidates);
		if (resolved.length === 1) return resolved;
		// Undecodable or mixed-subject extras: the broker's own HttpOnly cookie
		// outranks ambient `DSR` leftovers, but ambiguity within the broker's
		// own cookie still fails closed.
		return [...new Set(brokerValues)];
	}
	return candidates;
}

function selectBootstrapRefreshValue(
	values: string[],
	authenticatedSessionToken: string | undefined,
): string[] {
	if (values.length <= 1 || !authenticatedSessionToken) return values;
	const authenticatedSubject = decodeJwtClaims(authenticatedSessionToken)?.sub;
	if (!authenticatedSubject) return values;
	const matching = values
		.map((value, index) => ({
			claims: decodeJwtClaims(value),
			index,
			value,
		}))
		.filter(({ claims }) => claims?.sub === authenticatedSubject)
		.sort(
			(left, right) =>
				(right.claims?.iat ?? 0) - (left.claims?.iat ?? 0) ||
				(right.claims?.exp ?? 0) - (left.claims?.exp ?? 0) ||
				right.index - left.index,
		);
	return matching[0] ? [matching[0].value] : values;
}
