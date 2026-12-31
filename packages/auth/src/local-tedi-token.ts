import * as jose from "jose";
import { isLocalDemoRequest } from "./local-demo";

const ISSUER = "http://localhost/tedix-local-tedi";
const TYPE = "tedix-local-tedi+jwt";
const LIFETIME_SECONDS = 300;

/**
 * What a tedi may do on one app's MCP server in a local copy of Tedix. A
 * deployment registers a machine client per tedi and app with the sign-in
 * provider. A local copy has no provider, so the API signs the same facts.
 */
export interface LocalTediClaims {
	tediId: string;
	/** The registration's scopes. The gateway narrows them to the live profile. */
	scopes: string[];
	/** The exact MCP resource this is for. */
	audience: string;
}

/** The launcher makes a new key for each start and gives it to both Workers. */
export interface LocalTediKeyEnv {
	ENVIRONMENT?: string;
	DESCOPE_PROJECT_ID?: string;
	TEDIX_LOCAL_TEDI_KEY?: string;
}

/** Refuses outside a local copy, even when a deployment has the key set. */
function key(env: LocalTediKeyEnv, url: string): Uint8Array {
	if (
		!env.TEDIX_LOCAL_TEDI_KEY ||
		!isLocalDemoRequest({
			environment: env.ENVIRONMENT,
			projectId: env.DESCOPE_PROJECT_ID,
			url,
		})
	)
		throw new Error("Local tedi credentials are unavailable");
	return new TextEncoder().encode(env.TEDIX_LOCAL_TEDI_KEY);
}

export async function issueLocalTediToken(
	env: LocalTediKeyEnv,
	claims: LocalTediClaims,
): Promise<{ token: string; expiresAt: number }> {
	const now = Math.floor(Date.now() / 1000);
	const expiresAt = now + LIFETIME_SECONDS;
	const token = await new jose.SignJWT({ scope: claims.scopes.join(" ") })
		.setProtectedHeader({ alg: "HS256", typ: TYPE })
		.setIssuer(ISSUER)
		.setSubject(claims.tediId)
		.setAudience(claims.audience)
		.setIssuedAt(now)
		.setExpirationTime(expiresAt)
		.sign(key(env, claims.audience));
	return { token, expiresAt };
}

/** `url` is the address the request really came in on, not a forwarded one. */
export async function verifyLocalTediToken(
	env: LocalTediKeyEnv,
	token: string,
	options: { audience: string; url: string },
): Promise<LocalTediClaims & { issuer: string; expiresAt: number }> {
	const { payload } = await jose.jwtVerify(token, key(env, options.url), {
		algorithms: ["HS256"],
		audience: options.audience,
		issuer: ISSUER,
		requiredClaims: ["sub", "exp"],
		typ: TYPE,
	});
	return {
		tediId: payload.sub!,
		scopes: String(payload.scope ?? "")
			.split(" ")
			.filter(Boolean),
		audience: options.audience,
		issuer: ISSUER,
		expiresAt: payload.exp!,
	};
}

/** Chooses the verifier. It proves nothing about the token. */
export function isLocalTediToken(token: string): boolean {
	try {
		return jose.decodeProtectedHeader(token).typ === TYPE;
	} catch {
		return false;
	}
}
