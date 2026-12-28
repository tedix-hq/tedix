import {
	deriveHkdfHmacKey,
	hmacSha256,
	timingSafeEqual,
} from "@tedix/worker-kit/crypto";
import {
	decodeProtectedHeader,
	EncryptJWT,
	jwtDecrypt,
	jwtVerify,
	type JWTPayload,
	SignJWT,
} from "jose";
import { derivePkceS256Challenge } from "./oauth-cimd-state";

const CODE_LIFETIME = 120;
const ACCESS_LIFETIME = 300;
/** Rotation keeps the first expiry, so this is how long an approval lasts. */
export const PERSONAL_AGENT_ACCESS_DAYS = 30;
const REFRESH_LIFETIME = PERSONAL_AGENT_ACCESS_DAYS * 24 * 60 * 60;
const ACCESS_TYPE = "tedix-poppy-access+jwt";

/** Dispatch hint only. The resource must still verify the complete token. */
export function isPersonalAgentAccessToken(token: string): boolean {
	try {
		return decodeProtectedHeader(token).typ === ACCESS_TYPE;
	} catch {
		return false;
	}
}

export interface PersonalAgentIssuer {
	issuer: string;
	/** The company resource comes first, followed by service-specific resources. */
	resources: readonly [string, ...string[]];
}

export class PersonalAgentGrantError extends Error {
	constructor(
		readonly code: "invalid_grant" | "invalid_target" | "invalid_scope",
	) {
		super(code);
	}
}

function requireGrant(condition: unknown): asserts condition {
	if (!condition) throw new PersonalAgentGrantError("invalid_grant");
}

function checkTargets(
	issuer: PersonalAgentIssuer,
	resources: readonly string[],
) {
	if (resources.some((resource) => !issuer.resources.includes(resource))) {
		throw new PersonalAgentGrantError("invalid_target");
	}
}

type IssuerPurpose = "code" | "access" | "refresh" | "consent";

/**
 * Master secret(s) for the issuer. The first entry signs and seals new tokens.
 * Later entries are previous secrets kept only so tokens issued before a
 * rotation still verify until they expire.
 */
export type IssuerSecret = string | readonly string[];

function secretList(secret: IssuerSecret): [string, ...string[]] {
	const list = typeof secret === "string" ? [secret] : [...secret];
	const [current] = list;
	if (!current || list.some((entry) => !entry))
		throw new Error("Poppy issuer signing secret is unavailable");
	return list as [string, ...string[]];
}

async function issuerKeyFor(
	secret: string,
	issuer: string,
	purpose: IssuerPurpose,
) {
	const key = await deriveHkdfHmacKey(secret, `tedix:poppy:${purpose}:v1`);
	return hmacSha256(key, issuer);
}

/** The key that signs or seals new tokens. */
async function issuerKey(
	secret: IssuerSecret,
	issuer: string,
	purpose: IssuerPurpose,
) {
	const [current] = secretList(secret);
	return issuerKeyFor(current, issuer, purpose);
}

/** Opens with each accepted secret in turn; rethrows the last failure. */
async function openWithIssuerKeys<T>(
	secret: IssuerSecret,
	issuer: string,
	purpose: IssuerPurpose,
	open: (key: Uint8Array) => Promise<T>,
): Promise<T> {
	let failure: unknown;
	for (const entry of secretList(secret)) {
		try {
			return await open(await issuerKeyFor(entry, issuer, purpose));
		} catch (error) {
			failure = error;
		}
	}
	throw failure;
}

export async function sealPersonalAgentConsent(
	secret: IssuerSecret,
	issuer: string,
	claims: JWTPayload,
) {
	return new EncryptJWT(claims)
		.setIssuer(issuer)
		.setProtectedHeader({ alg: "dir", enc: "A256GCM" })
		.encrypt(await issuerKey(secret, issuer, "consent"));
}

export async function openPersonalAgentConsent(
	secret: IssuerSecret,
	issuer: string,
	token: string,
) {
	const result = await openWithIssuerKeys(secret, issuer, "consent", (key) =>
		jwtDecrypt(token, key, {
			issuer,
			keyManagementAlgorithms: ["dir"],
			contentEncryptionAlgorithms: ["A256GCM"],
			requiredClaims: ["jti", "exp"],
		}),
	).catch(() => null);
	return result?.payload ?? null;
}

/** Called by the sign-in flow after the user approves these exact scopes. */
export async function mintPersonalAgentAuthorizationCode(
	secret: IssuerSecret,
	issuer: PersonalAgentIssuer,
	grant: {
		subject: string;
		clientId: string;
		redirectUri: string;
		codeChallenge: string;
		scope: string;
		resources: string[];
	},
): Promise<string> {
	checkTargets(issuer, grant.resources);
	requireGrant(/^[A-Za-z0-9_-]{43}$/.test(grant.codeChallenge));
	return new EncryptJWT({
		client_id: grant.clientId,
		redirect_uri: grant.redirectUri,
		code_challenge: grant.codeChallenge,
		scope: grant.scope,
		resources: grant.resources,
	})
		.setProtectedHeader({ alg: "dir", enc: "A256GCM" })
		.setIssuer(issuer.issuer)
		.setSubject(grant.subject)
		.setJti(crypto.randomUUID())
		.setExpirationTime(`${CODE_LIFETIME}s`)
		.encrypt(await issuerKey(secret, issuer.issuer, "code"));
}

export async function exchangePersonalAgentAuthorizationCode(
	secret: IssuerSecret,
	issuer: PersonalAgentIssuer,
	input: {
		code: string;
		clientId: string;
		redirectUri: string;
		codeVerifier: string;
		resources: string[];
		claimCode: (
			expiresAt: number,
			grant: PersonalAgentRefreshGrant,
		) => Promise<boolean>;
	},
) {
	const audience = input.resources[0] ?? issuer.resources[0];
	if (input.resources.length > 1)
		throw new PersonalAgentGrantError("invalid_target");
	checkTargets(issuer, [audience]);

	const grant = await openWithIssuerKeys(secret, issuer.issuer, "code", (key) =>
		jwtDecrypt(input.code, key, {
			issuer: issuer.issuer,
			keyManagementAlgorithms: ["dir"],
			contentEncryptionAlgorithms: ["A256GCM"],
			requiredClaims: ["sub", "jti", "exp"],
		}),
	).catch(() => {
		throw new PersonalAgentGrantError("invalid_grant");
	});
	const {
		sub,
		jti,
		exp,
		client_id,
		redirect_uri,
		code_challenge,
		scope,
		resources,
	} = grant.payload;
	const challenge = await derivePkceS256Challenge(input.codeVerifier).catch(
		() => null,
	);
	requireGrant(
		client_id === input.clientId &&
			redirect_uri === input.redirectUri &&
			challenge &&
			typeof code_challenge === "string" &&
			timingSafeEqual(code_challenge, challenge) &&
			typeof sub === "string" &&
			typeof scope === "string" &&
			typeof jti === "string" &&
			typeof exp === "number" &&
			Array.isArray(resources),
	);
	if (resources.length && !resources.includes(audience)) {
		throw new PersonalAgentGrantError("invalid_target");
	}

	return issueInitialPersonalAgentTokens(secret, issuer, {
		id: jti,
		subject: sub,
		clientId: client_id,
		resource: audience,
		resources: resources.length ? resources : issuer.resources,
		scope,
		claim: (issued) => input.claimCode(exp, issued),
	});
}

export async function issueInitialPersonalAgentTokens(
	secret: IssuerSecret,
	issuer: PersonalAgentIssuer,
	{
		claim,
		...grant
	}: Omit<PersonalAgentRefreshGrant, "generation" | "expiresAt"> & {
		claim: (grant: PersonalAgentRefreshGrant) => Promise<boolean>;
	},
) {
	checkTargets(issuer, grant.resources ?? [grant.resource]);
	if (grant.resources) requireGrant(grant.resources.includes(grant.resource));
	const expiresAt = Math.floor(Date.now() / 1000) + REFRESH_LIFETIME;
	const issued = { ...grant, generation: 0, expiresAt };
	const tokens = await issuePersonalAgentTokens(secret, issuer, issued);
	requireGrant(await claim(issued));
	return tokens;
}

export interface PersonalAgentRefreshGrant {
	id: string;
	subject: string;
	clientId: string;
	resource: string;
	/** Services covered by consent. Older grants prove only their original audience. */
	resources?: readonly string[];
	scope: string;
	generation: number;
	/** Unix time in seconds. */
	expiresAt: number;
}

async function issuePersonalAgentTokens(
	secret: IssuerSecret,
	issuer: PersonalAgentIssuer,
	grant: PersonalAgentRefreshGrant,
	access: Pick<PersonalAgentRefreshGrant, "resource" | "scope"> = grant,
) {
	const accessToken = await new SignJWT({
		client_id: grant.clientId,
		scope: access.scope,
		grant_id: grant.id,
	})
		.setProtectedHeader({ alg: "HS256", typ: ACCESS_TYPE })
		.setIssuer(issuer.issuer)
		.setSubject(grant.subject)
		.setAudience(access.resource)
		.setJti(crypto.randomUUID())
		.setIssuedAt()
		.setExpirationTime(`${ACCESS_LIFETIME}s`)
		.sign(await issuerKey(secret, issuer.issuer, "access"));
	const refreshToken = await new EncryptJWT({
		client_id: grant.clientId,
		scope: grant.scope,
		resources: grant.resources,
		generation: grant.generation,
	})
		.setProtectedHeader({ alg: "dir", enc: "A256GCM" })
		.setIssuer(issuer.issuer)
		.setSubject(grant.subject)
		.setAudience(grant.resource)
		.setJti(grant.id)
		.setExpirationTime(grant.expiresAt)
		.encrypt(await issuerKey(secret, issuer.issuer, "refresh"));

	return {
		access_token: accessToken,
		refresh_token: refreshToken,
		token_type: "Bearer",
		expires_in: ACCESS_LIFETIME,
		scope: access.scope,
	};
}

export async function readPersonalAgentRefreshToken(
	secret: IssuerSecret,
	issuer: PersonalAgentIssuer,
	token: string,
	clientId: string,
): Promise<PersonalAgentRefreshGrant> {
	const { payload } = await openWithIssuerKeys(
		secret,
		issuer.issuer,
		"refresh",
		(key) =>
			jwtDecrypt(token, key, {
				issuer: issuer.issuer,
				keyManagementAlgorithms: ["dir"],
				contentEncryptionAlgorithms: ["A256GCM"],
				requiredClaims: [
					"sub",
					"aud",
					"jti",
					"exp",
					"client_id",
					"scope",
					"generation",
				],
			}),
	).catch(() => {
		throw new PersonalAgentGrantError("invalid_grant");
	});
	const { sub, aud, jti, exp, client_id, scope, generation, resources } =
		payload;
	requireGrant(
		client_id === clientId &&
			typeof sub === "string" &&
			typeof aud === "string" &&
			typeof jti === "string" &&
			typeof exp === "number" &&
			typeof scope === "string" &&
			(resources === undefined ||
				(Array.isArray(resources) &&
					resources.every((r) => typeof r === "string") &&
					resources.includes(aud))) &&
			typeof generation === "number" &&
			Number.isSafeInteger(generation) &&
			generation >= 0,
	);
	return {
		id: jti,
		subject: sub,
		clientId,
		resource: aud,
		...(resources !== undefined && { resources }),
		scope,
		generation,
		expiresAt: exp,
	};
}

export async function exchangePersonalAgentRefreshToken(
	secret: IssuerSecret,
	issuer: PersonalAgentIssuer,
	input: {
		token: string;
		clientId: string;
		resources: string[];
		scope?: string;
		rotate: (grant: PersonalAgentRefreshGrant) => Promise<boolean>;
	},
) {
	const grant = await readPersonalAgentRefreshToken(
		secret,
		issuer,
		input.token,
		input.clientId,
	);
	const resource = input.resources[0] ?? grant.resource;
	checkTargets(issuer, [resource]);
	if (
		input.resources.length > 1 ||
		!(grant.resources ?? [grant.resource]).includes(resource)
	) {
		throw new PersonalAgentGrantError("invalid_target");
	}
	const approved = new Set(grant.scope.split(" "));
	const requested = new Set((input.scope ?? grant.scope).split(" "));
	for (const name of requested) {
		if (!name || !approved.has(name))
			throw new PersonalAgentGrantError("invalid_scope");
	}
	// Narrow only this access token. Rotation preserves the original grant.
	const tokens = await issuePersonalAgentTokens(
		secret,
		issuer,
		{
			...grant,
			generation: grant.generation + 1,
		},
		{ resource, scope: [...requested].join(" ") },
	);
	requireGrant(await input.rotate(grant));
	return tokens;
}

/**
 * Proves the token only. An account request must also check that the grant it
 * names is still connected.
 */
export async function verifyPersonalAgentAccessToken(
	secret: IssuerSecret,
	issuer: PersonalAgentIssuer,
	expected: { token: string; resource: string; clientId?: string },
) {
	checkTargets(issuer, [expected.resource]);
	const { payload } = await openWithIssuerKeys(
		secret,
		issuer.issuer,
		"access",
		(key) =>
			jwtVerify(expected.token, key, {
				algorithms: ["HS256"],
				typ: ACCESS_TYPE,
				issuer: issuer.issuer,
				audience: expected.resource,
				requiredClaims: ["exp", "sub", "client_id", "scope", "grant_id"],
			}),
	);
	requireGrant(
		payload.aud === expected.resource &&
			typeof payload.client_id === "string" &&
			(expected.clientId === undefined ||
				payload.client_id === expected.clientId) &&
			typeof payload.sub === "string" &&
			typeof payload.scope === "string" &&
			typeof payload.grant_id === "string",
	);
	return {
		subject: payload.sub,
		clientId: payload.client_id,
		scope: payload.scope,
		grantId: payload.grant_id,
	};
}
