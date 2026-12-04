import { PersonalAgentDiscoveryConfigSchema } from "@tedix/api-contract/schemas/organization";
import { POPPY_SCOPES } from "@tedix/api-contract/schemas/personal-agent-session";
import {
	createPersonalAgentAssertionVerifier,
	PERSONAL_AGENT_ASSERTION_ALGORITHMS,
} from "@tedix/auth/personal-agent-assertion";
import {
	exchangePersonalAgentAuthorizationCode,
	exchangePersonalAgentRefreshToken,
	PersonalAgentGrantError,
	readPersonalAgentRefreshToken,
	type PersonalAgentIssuer,
} from "@tedix/auth/personal-agent-issuer";
import { coreDb } from "@tedix/db/core-store/scope";
import {
	getOrganizationById,
	isOrganizationOffboarding,
} from "@tedix/db/queries/organizations";
import {
	claimPersonalAgentOAuthProof,
	revokePersonalAgentRefreshGrant,
	rotatePersonalAgentRefreshGrant,
} from "@tedix/db/queries/personal-agent-sessions";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { poppyAgentIdentityDocuments } from "./poppy-agent-identity";
import {
	POPPY_CODE_GRANT,
	POPPY_REFRESH_GRANT,
	poppyIssuerUrl,
} from "./poppy-issuer-config";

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

const scopeDescriptions = {
	[POPPY_SCOPES.mcp]: [
		"Use the company's public MCP tools. A tool can send information or make a change.",
		"irreversible",
		true,
	],
	[POPPY_SCOPES.tasks]: [
		"See which tasks the company offers to personal agents.",
		"none",
		false,
	],
	[POPPY_SCOPES.feedback]: [
		"Send the company a report about a task. The company can receive information included in the report.",
		"irreversible",
		true,
	],
	[POPPY_SCOPES.readConversation]: [
		"Read messages and events in your agent's conversation with the company.",
		"none",
		true,
	],
	[POPPY_SCOPES.writeConversation]: [
		"Start or update a conversation, send messages, and ask to speak with a person.",
		"irreversible",
		true,
	],
} as const;

export function poppyResourceScopes(
	policy: NonNullable<Awaited<ReturnType<typeof loadPoppyIssuer>>>["policy"],
) {
	const available = [
		POPPY_SCOPES.mcp,
		...(policy.interfaces ? [POPPY_SCOPES.tasks] : []),
		...(policy.interfaces?.feedback ? [POPPY_SCOPES.feedback] : []),
		...(policy.companyAgent
			? [POPPY_SCOPES.readConversation, POPPY_SCOPES.writeConversation]
			: []),
	];
	return {
		scopes: Object.fromEntries(
			available.map((scope) => [scope, scopeDescriptions[scope][0]]),
		),
		scope_hints: Object.fromEntries(
			available.map((scope) => {
				const [, changes, personal_data] = scopeDescriptions[scope];
				return [scope, { changes, personal_data }];
			}),
		),
	};
}

export function poppyIssuerMetadata({
	issuer,
	policy,
}: NonNullable<Awaited<ReturnType<typeof loadPoppyIssuer>>>) {
	return {
		issuer: issuer.issuer,
		protected_resources: issuer.resources,
		scopes_supported: Object.keys(poppyResourceScopes(policy).scopes),
		token_endpoint: `${issuer.issuer}/token`,
		client_id_metadata_document_supported: true,
		token_endpoint_auth_methods_supported: ["private_key_jwt"],
		token_endpoint_auth_signing_alg_values_supported:
			PERSONAL_AGENT_ASSERTION_ALGORITHMS,
		grant_types_supported: [POPPY_CODE_GRANT, POPPY_REFRESH_GRANT],
		revocation_endpoint: `${issuer.issuer}/revoke`,
		revocation_endpoint_auth_methods_supported: ["private_key_jwt"],
		revocation_endpoint_auth_signing_alg_values_supported:
			PERSONAL_AGENT_ASSERTION_ALGORITHMS,
		code_challenge_methods_supported: ["S256"],
		// Only the token exchange is served. There is no browser authorization endpoint.
		response_types_supported: [],
	};
}

let verifyAssertion:
	| ReturnType<typeof createPersonalAgentAssertionVerifier>
	| undefined;

type PoppyIssuerContext = NonNullable<
	Awaited<ReturnType<typeof loadPoppyIssuer>>
>;
type ClientAssertion = {
	assertion: string;
	assertionType: string;
	clientId?: string;
};

async function authenticatePoppyClient(
	env: CloudflareEnv,
	{ issuer, db, organizationId, policy }: PoppyIssuerContext,
	input: ClientAssertion,
) {
	verifyAssertion ??= createPersonalAgentAssertionVerifier(
		poppyAgentIdentityDocuments(env),
	);
	return verifyAssertion({
		...input,
		issuer: issuer.issuer,
		policy,
		claimAssertion: async ({ clientId, jti, expiresAt }) =>
			claimPersonalAgentOAuthProof(db, {
				organizationId,
				digest: await sha256Hex(
					JSON.stringify([issuer.issuer, "assertion", clientId, jti]),
				),
				expiresAt: Math.ceil(expiresAt * 1000),
				now: Date.now(),
			}),
	});
}

export async function exchangePoppyCode(
	env: CloudflareEnv,
	context: PoppyIssuerContext,
	input: ClientAssertion & {
		code: string;
		codeVerifier: string;
		redirectUri: string;
		resources: string[];
	},
) {
	const { issuer, db, organizationId } = context;
	const clientId = await authenticatePoppyClient(env, context, input);
	return exchangePersonalAgentAuthorizationCode(
		env.SECRETS_MASTER_KEY,
		issuer,
		{
			...input,
			clientId,
			claimCode: async (id, expiresAt, refreshExpiresAt) =>
				claimPersonalAgentOAuthProof(db, {
					organizationId,
					digest: await sha256Hex(JSON.stringify([issuer.issuer, "code", id])),
					expiresAt: expiresAt * 1000,
					now: Date.now(),
					refreshGrant: { id, expiresAt: refreshExpiresAt * 1000 },
				}),
		},
	);
}

export async function refreshPoppyTokens(
	env: CloudflareEnv,
	context: PoppyIssuerContext,
	input: ClientAssertion & {
		token: string;
		resources: string[];
		scope?: string;
	},
) {
	const clientId = await authenticatePoppyClient(env, context, input);
	return exchangePersonalAgentRefreshToken(
		env.SECRETS_MASTER_KEY,
		context.issuer,
		{
			...input,
			clientId,
			rotate: (id, generation) =>
				rotatePersonalAgentRefreshGrant(context.db, {
					organizationId: context.organizationId,
					id,
					generation,
					now: Date.now(),
				}),
		},
	);
}

export async function revokePoppyToken(
	env: CloudflareEnv,
	context: PoppyIssuerContext,
	input: ClientAssertion & { token: string },
) {
	const clientId = await authenticatePoppyClient(env, context, input);
	const grant = await readPersonalAgentRefreshToken(
		env.SECRETS_MASTER_KEY,
		context.issuer,
		input.token,
		clientId,
	).catch((error: unknown) => {
		// Revocation is idempotent and does not disclose token ownership.
		if (error instanceof PersonalAgentGrantError) return null;
		throw error;
	});
	if (!grant) return;
	await revokePersonalAgentRefreshGrant(context.db, {
		organizationId: context.organizationId,
		id: grant.id,
		generation: grant.generation,
		now: Date.now(),
	});
}
