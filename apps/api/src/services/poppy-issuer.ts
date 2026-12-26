import { PersonalAgentDiscoveryConfigSchema } from "@tedix/api-contract/schemas/organization-discovery";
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
	type PersonalAgentRefreshGrant,
} from "@tedix/auth/personal-agent-issuer";
import { coreDb } from "@tedix/db/core-store/scope";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { isOrganizationOffboarding } from "@tedix/db/queries/organizations/policy";
import {
	claimPersonalAgentOAuthProof,
	revokePersonalAgentRefreshGrant,
	rotatePersonalAgentRefreshGrant,
} from "@tedix/db/queries/personal-agent-sessions";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { createLogger } from "@tedix/worker-kit/logger";
import { poppyAgentIdentityDocuments } from "./poppy-agent-identity";
import {
	POPPY_CODE_GRANT,
	POPPY_DEVICE_GRANT,
	POPPY_REFRESH_GRANT,
	poppyIssuerUrl,
} from "./poppy-issuer-config";

/** Metadata-only: event names and organization IDs, never tokens or codes. */
export const poppyIssuerLog = createLogger<{
	organizationId: string;
	endpoint: string;
	code: string;
}>({
	component: "poppy-issuer",
});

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
	return {
		issuer,
		db,
		organizationId: organization.id,
		organizationName: organization.name,
		policy: config.data,
	};
}

export type PoppyIssuerContext = NonNullable<
	Awaited<ReturnType<typeof loadPoppyIssuer>>
>;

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

export function poppyResourceScopes(policy: PoppyIssuerContext["policy"]) {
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

export function poppyDirectSignInScopes(policy: PoppyIssuerContext["policy"]) {
	const published = poppyResourceScopes(policy);
	const configured = new Map(Object.entries(policy.directSignIn?.scopes ?? {}));
	for (const scope of Object.keys(scopeDescriptions)) {
		if (!configured.has(scope)) continue;
		const description = published.scopes[scope];
		if (description === undefined) configured.delete(scope);
		else configured.set(scope, description);
	}
	return {
		scopes: Object.fromEntries(configured),
		scope_hints: Object.fromEntries(
			Object.entries(published.scope_hints).filter(([scope]) =>
				configured.has(scope),
			),
		),
	};
}

export function poppyIssuerMetadata({ issuer, policy }: PoppyIssuerContext) {
	const direct = policy.directSignIn;
	return {
		issuer: issuer.issuer,
		protected_resources: issuer.resources,
		scopes_supported: Object.keys(
			(direct ? poppyDirectSignInScopes(policy) : poppyResourceScopes(policy))
				.scopes,
		),
		token_endpoint: `${issuer.issuer}/token`,
		client_id_metadata_document_supported: true,
		token_endpoint_auth_methods_supported: ["private_key_jwt"],
		token_endpoint_auth_signing_alg_values_supported:
			PERSONAL_AGENT_ASSERTION_ALGORITHMS,
		grant_types_supported: [
			POPPY_REFRESH_GRANT,
			...(direct ? [POPPY_CODE_GRANT, POPPY_DEVICE_GRANT] : []),
		],
		revocation_endpoint: `${issuer.issuer}/revoke`,
		revocation_endpoint_auth_methods_supported: ["private_key_jwt"],
		revocation_endpoint_auth_signing_alg_values_supported:
			PERSONAL_AGENT_ASSERTION_ALGORITHMS,
		code_challenge_methods_supported: ["S256"],
		response_types_supported: direct ? ["code"] : [],
		...(direct && {
			authorization_endpoint: `${issuer.issuer}/authorize`,
			device_authorization_endpoint: `${issuer.issuer}/device_authorization`,
			authorization_response_iss_parameter_supported: true,
		}),
	};
}

let verifyAssertion:
	| ReturnType<typeof createPersonalAgentAssertionVerifier>
	| undefined;

export type ClientAssertion = {
	assertion: string;
	assertionType: string;
	clientId?: string;
};

export async function authenticatePoppyClient(
	env: CloudflareEnv,
	context: PoppyIssuerContext,
	input: ClientAssertion,
) {
	const { issuer, policy } = context;
	verifyAssertion ??= createPersonalAgentAssertionVerifier(
		poppyAgentIdentityDocuments(env),
	);
	return verifyAssertion({
		...input,
		issuer: issuer.issuer,
		policy,
		claimAssertion: ({ clientId, jti, expiresAt }) =>
			claimPoppyProof(context, ["assertion", clientId, jti], expiresAt),
	});
}

function grantDetails(grant: PersonalAgentRefreshGrant, clientName?: string) {
	return {
		userId: grant.subject,
		clientId: grant.clientId,
		clientName: clientName ?? null,
		scope: grant.scope,
	};
}

export async function claimPoppyProof(
	{ issuer, db, organizationId }: PoppyIssuerContext,
	proof: string[],
	expiresAt: number,
	issued?: { grant: PersonalAgentRefreshGrant; clientName?: string },
) {
	return claimPersonalAgentOAuthProof(db, {
		organizationId,
		digest: await sha256Hex(JSON.stringify([issuer.issuer, ...proof])),
		expiresAt: Math.ceil(expiresAt * 1000),
		now: Date.now(),
		refreshGrant: issued && {
			id: issued.grant.id,
			expiresAt: issued.grant.expiresAt * 1000,
			...grantDetails(issued.grant, issued.clientName),
		},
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
	const { issuer } = context;
	const { clientId, clientName } = await authenticatePoppyClient(
		env,
		context,
		input,
	);
	return exchangePersonalAgentAuthorizationCode(
		env.SECRETS_MASTER_KEY,
		issuer,
		{
			...input,
			clientId,
			claimCode: (expiresAt, grant) =>
				claimPoppyProof(context, ["code", grant.id], expiresAt, {
					grant,
					clientName,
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
	const { clientId, clientName } = await authenticatePoppyClient(
		env,
		context,
		input,
	);
	return exchangePersonalAgentRefreshToken(
		env.SECRETS_MASTER_KEY,
		context.issuer,
		{
			...input,
			clientId,
			rotate: (grant) =>
				rotatePersonalAgentRefreshGrant(context.db, {
					organizationId: context.organizationId,
					id: grant.id,
					generation: grant.generation,
					now: Date.now(),
					details: grantDetails(grant, clientName),
				}),
		},
	);
}

export async function revokePoppyToken(
	env: CloudflareEnv,
	context: PoppyIssuerContext,
	input: ClientAssertion & { token: string },
) {
	const { clientId } = await authenticatePoppyClient(env, context, input);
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
	poppyIssuerLog.info("Poppy issuer revoked a refresh grant", {
		event: "poppy_issuer.grant_revoked",
		organizationId: context.organizationId,
	});
}
