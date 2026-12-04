import { PersonalAgentDiscoveryConfigSchema } from "@tedix/api-contract/schemas/organization";
import {
	createPersonalAgentAssertionVerifier,
	PERSONAL_AGENT_ASSERTION_ALGORITHMS,
} from "@tedix/auth/personal-agent-assertion";
import {
	exchangePersonalAgentAuthorizationCode,
	type PersonalAgentIssuer,
} from "@tedix/auth/personal-agent-issuer";
import { coreDb } from "@tedix/db/core-store/scope";
import {
	getOrganizationById,
	isOrganizationOffboarding,
} from "@tedix/db/queries/organizations";
import { claimPersonalAgentOAuthProof } from "@tedix/db/queries/personal-agent-sessions";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { poppyAgentIdentityDocuments } from "./poppy-agent-identity";
import { POPPY_CODE_GRANT, poppyIssuerUrl } from "./poppy-issuer-config";

export async function loadPoppyIssuer(
	env: CloudflareEnv,
	organizationId: string,
) {
	const issuerUrl = poppyIssuerUrl(env.API_URL, organizationId);
	if (!issuerUrl) return null;
	const db = coreDb(env);
	const organization = await getOrganizationById(db, organizationId);
	if (
		!organization?.features?.os ||
		isOrganizationOffboarding(organization.metadata)
	) {
		return null;
	}
	const config = PersonalAgentDiscoveryConfigSchema.safeParse(
		organization.metadata?.personalAgentProtocol,
	);
	if (!config.success) return null;
	const domain = `https://${config.data.domain.toLowerCase()}`;
	const issuer: PersonalAgentIssuer = {
		issuer: issuerUrl,
		resources:
			domain === config.data.mcpUrl ? [domain] : [domain, config.data.mcpUrl],
	};
	return { issuer, db, organizationId: organization.id, policy: config.data };
}

export function poppyIssuerMetadata(issuer: PersonalAgentIssuer) {
	return {
		issuer: issuer.issuer,
		protected_resources: issuer.resources,
		token_endpoint: `${issuer.issuer}/token`,
		client_id_metadata_document_supported: true,
		token_endpoint_auth_methods_supported: ["private_key_jwt"],
		token_endpoint_auth_signing_alg_values_supported:
			PERSONAL_AGENT_ASSERTION_ALGORITHMS,
		grant_types_supported: [POPPY_CODE_GRANT],
		code_challenge_methods_supported: ["S256"],
		// Only the token exchange is served. There is no browser authorization endpoint.
		response_types_supported: [],
	};
}

let verifyAssertion:
	| ReturnType<typeof createPersonalAgentAssertionVerifier>
	| undefined;

export async function exchangePoppyCode(
	env: CloudflareEnv,
	context: NonNullable<Awaited<ReturnType<typeof loadPoppyIssuer>>>,
	input: {
		assertion: string;
		assertionType: string;
		clientId?: string;
		code: string;
		codeVerifier: string;
		redirectUri: string;
		resources: string[];
	},
) {
	const { issuer, db, organizationId, policy } = context;
	verifyAssertion ??= createPersonalAgentAssertionVerifier(
		poppyAgentIdentityDocuments(env),
	);
	const claim = async (proof: string[], expiresAt: number) =>
		claimPersonalAgentOAuthProof(db, {
			organizationId,
			digest: await sha256Hex(JSON.stringify([issuer.issuer, ...proof])),
			expiresAt: Math.ceil(expiresAt * 1000),
			now: Date.now(),
		});
	const clientId = await verifyAssertion({
		...input,
		issuer: issuer.issuer,
		policy,
		claimAssertion: ({ clientId, jti, expiresAt }) =>
			claim(["assertion", clientId, jti], expiresAt),
	});
	return exchangePersonalAgentAuthorizationCode(
		env.SECRETS_MASTER_KEY,
		issuer,
		{
			...input,
			clientId,
			claimCode: (id, expiresAt) => claim(["code", id], expiresAt),
		},
	);
}
