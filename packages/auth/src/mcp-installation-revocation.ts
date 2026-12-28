import { compactVerify, createLocalJWKSet, type JSONWebKeySet } from "jose";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { buildDescopeMcpDiscoveryUrl } from "./descope-mcp";
import { hasResourceAudience } from "./resource-audience";
import { DESCOPE_MANAGEMENT_BASE_URL, type DescopeEnv } from "./types";

/** Identify a verified JWT by its signed contents without storing the bearer. */
export function mcpAccessTokenDigest(token: string): Promise<string> {
	return sha256Hex(token.slice(0, token.lastIndexOf(".")));
}

/** The signed token is malformed, forged, or not for this installation. */
export class McpRevocationProofError extends Error {
	constructor() {
		super("Invalid installation proof");
		this.name = "McpRevocationProofError";
	}
}

/** Expired access tokens prove only which installation may be revoked, never access. */
export async function verifyMcpRevocationProof(
	env: DescopeEnv,
	input: {
		accessToken: string;
		refreshToken: string;
		resourceUrl: string;
		mcpServerId: string;
	},
	fetcher: typeof fetch = fetch,
) {
	// Agent tokens name this issuer even when sign-in uses a custom domain.
	const discoveryUrl = buildDescopeMcpDiscoveryUrl({
		baseUrl: DESCOPE_MANAGEMENT_BASE_URL,
		projectId: env.DESCOPE_PROJECT_ID,
		resourceId: input.mcpServerId,
	});
	const read = async (url: string) => {
		const response = await fetcher(url, {
			redirect: "manual",
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok) throw new Error("OAuth metadata unavailable");
		return response.json();
	};
	const metadata = (await read(discoveryUrl)) as {
		issuer: string;
		jwks_uri: string;
		revocation_endpoint: string;
	};
	const issuer = discoveryUrl.replace("/.well-known/openid-configuration", "");
	if (metadata.issuer !== issuer) throw new Error("OAuth issuer mismatch");
	for (const endpoint of [metadata.jwks_uri, metadata.revocation_endpoint]) {
		const url = new URL(endpoint);
		if (
			url.protocol !== "https:" ||
			url.origin !== new URL(issuer).origin ||
			url.username ||
			url.password
		)
			throw new Error("OAuth endpoint mismatch");
	}
	const keys = (await read(metadata.jwks_uri)) as JSONWebKeySet;
	const keySet = createLocalJWKSet(keys);
	const readProof = async (token: string, type: string) => {
		try {
			const verified = await compactVerify(token, keySet, {
				algorithms: ["RS256", "PS256", "ES256"],
			});
			const claims = JSON.parse(new TextDecoder().decode(verified.payload));
			if (
				claims?.iss === issuer &&
				hasResourceAudience(claims, input.resourceUrl) &&
				claims.token_type === type &&
				claims.entityType !== "tedi" &&
				typeof claims.sub === "string" &&
				claims.sub &&
				typeof claims.azp === "string" &&
				claims.azp &&
				typeof claims.dci === "string" &&
				claims.dci
			)
				return claims as Record<string, unknown> & { sub: string; azp: string };
		} catch {
			throw new McpRevocationProofError();
		}
		throw new McpRevocationProofError();
	};
	const [access, refresh] = await Promise.all([
		readProof(input.accessToken, "access_token"),
		readProof(input.refreshToken, "refresh_token"),
	]);
	const revision = access.tedixConsentRevision;
	if (
		access.sub !== refresh.sub ||
		access.azp !== refresh.azp ||
		access.dci !== refresh.dci ||
		revision !== refresh.tedixConsentRevision
	)
		throw new McpRevocationProofError();
	const proof = {
		descopeUserId: access.sub,
		clientId: access.azp,
		revocationEndpoint: metadata.revocation_endpoint,
	};
	if (revision !== undefined) {
		if (
			typeof revision !== "string" ||
			!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(revision)
		)
			throw new McpRevocationProofError();
		return { ...proof, revision };
	}
	// Consent is shared. The signed refresh token identifies the family and
	// the access token from the same issuance identifies the bearer to refuse.
	if (
		access.tedixSelectedOrganizations !== undefined ||
		refresh.tedixSelectedOrganizations !== undefined ||
		!Number.isSafeInteger(access.iat) ||
		access.iat !== refresh.iat ||
		typeof access.exp !== "number" ||
		!Number.isSafeInteger(access.exp) ||
		access.exp <= 0
	)
		throw new McpRevocationProofError();
	return {
		...proof,
		accessTokenDigest: await mcpAccessTokenDigest(input.accessToken),
		expiresAt: access.exp,
	};
}
