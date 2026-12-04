import {
	deriveHkdfHmacKey,
	hmacSha256,
	timingSafeEqual,
} from "@tedix/worker-kit/crypto";
import { EncryptJWT, jwtDecrypt, jwtVerify, SignJWT } from "jose";
import { derivePkceS256Challenge } from "./oauth-cimd-state";

const CODE_LIFETIME = 120;
const ACCESS_LIFETIME = 300;
const ACCESS_TYPE = "tedix-poppy-access+jwt";

export interface PersonalAgentIssuer {
	issuer: string;
	/** The company resource comes first, followed by service-specific resources. */
	resources: readonly [string, ...string[]];
}

export class PersonalAgentGrantError extends Error {
	constructor(readonly code: "invalid_grant" | "invalid_target") {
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

async function issuerKey(
	secret: string,
	issuer: string,
	purpose: "code" | "access",
) {
	if (!secret) throw new Error("Poppy issuer signing secret is unavailable");
	const key = await deriveHkdfHmacKey(secret, `tedix:poppy:${purpose}:v1`);
	return hmacSha256(key, issuer);
}

/** Called by the sign-in flow after the user approves these exact scopes. */
export async function mintPersonalAgentAuthorizationCode(
	secret: string,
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
	secret: string,
	issuer: PersonalAgentIssuer,
	input: {
		code: string;
		clientId: string;
		redirectUri: string;
		codeVerifier: string;
		resources: string[];
		claimCode: (id: string, expiresAt: number) => Promise<boolean>;
	},
) {
	const audience = input.resources[0] ?? issuer.resources[0];
	if (input.resources.length > 1)
		throw new PersonalAgentGrantError("invalid_target");
	checkTargets(issuer, [audience]);

	const key = await issuerKey(secret, issuer.issuer, "code");
	const grant = await jwtDecrypt(input.code, key, {
		issuer: issuer.issuer,
		keyManagementAlgorithms: ["dir"],
		contentEncryptionAlgorithms: ["A256GCM"],
		requiredClaims: ["sub", "jti", "exp"],
	}).catch(() => {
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

	const accessToken = await new SignJWT({ client_id, scope })
		.setProtectedHeader({ alg: "HS256", typ: ACCESS_TYPE })
		.setIssuer(issuer.issuer)
		.setSubject(sub)
		.setAudience(audience)
		.setJti(crypto.randomUUID())
		.setIssuedAt()
		.setExpirationTime(`${ACCESS_LIFETIME}s`)
		.sign(await issuerKey(secret, issuer.issuer, "access"));
	requireGrant(await input.claimCode(jti, exp));

	return {
		access_token: accessToken,
		token_type: "Bearer",
		expires_in: ACCESS_LIFETIME,
		scope,
	};
}

export async function verifyPersonalAgentAccessToken(
	secret: string,
	issuer: PersonalAgentIssuer,
	expected: { token: string; resource: string; clientId: string },
) {
	checkTargets(issuer, [expected.resource]);
	const { payload } = await jwtVerify(
		expected.token,
		await issuerKey(secret, issuer.issuer, "access"),
		{
			algorithms: ["HS256"],
			typ: ACCESS_TYPE,
			issuer: issuer.issuer,
			audience: expected.resource,
			requiredClaims: ["exp", "sub", "client_id", "scope"],
		},
	);
	requireGrant(
		payload.aud === expected.resource &&
			payload.client_id === expected.clientId &&
			typeof payload.sub === "string" &&
			typeof payload.scope === "string",
	);
	return { subject: payload.sub, scope: payload.scope };
}
