import {
	createPersonalAgentSessionVerifier,
	PersonalAgentSessionFailure,
} from "@tedix/auth/personal-agent-session";
import { PersonalAgentDiscoveryConfigSchema } from "@tedix/api-contract/schemas/organization-discovery";
import {
	POPPY_SCOPES,
	type PersonalAgentSessionRequestSchema,
	type PoppyScope,
} from "@tedix/api-contract/schemas/personal-agent-session";
import { verifyPersonalAgentAccessToken } from "@tedix/auth/personal-agent-issuer";
import type * as z from "zod";
import type { DbClient } from "@tedix/db/client";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { isOrganizationOffboarding } from "@tedix/db/queries/organizations/policy";
import {
	consumePersonalAgentClientRate,
	continuePersonalAgentSession,
	recordPersonalAgentGrantUse,
} from "@tedix/db/queries/personal-agent-sessions";
import { poppyAgentIdentityDocuments } from "./poppy-agent-identity";
import { poppyIssuerUrl } from "./poppy-issuer-config";

type IdentityHostEnv = Pick<CloudflareEnv, "API_URL" | "SECRETS_MASTER_KEY"> &
	CoreStoreEnv;

/** Rate bucket shared by every unidentified visitor of one organization. */
const UNIDENTIFIED_RATE_BUCKET = "poppy:unidentified";

// One verifier per isolate, like its caches; the Worker env is fixed there.
let verifier: ReturnType<typeof createPersonalAgentSessionVerifier> | undefined;
function verifierFor(env: IdentityHostEnv) {
	verifier ??= createPersonalAgentSessionVerifier(
		poppyAgentIdentityDocuments(env),
	);
	return verifier;
}

function jwtSegment(token: string, index: number): Record<string, unknown> {
	try {
		const segment = token.split(".")[index] ?? "";
		const json = atob(segment.replace(/-/g, "+").replace(/_/g, "/"));
		const value: unknown = JSON.parse(json);
		return value && typeof value === "object"
			? (value as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

/**
 * A refused Session names only public claim fields next to what this door
 * expected, so an operator can tell a wrong audience, URL, clock or issuer
 * apart. The token, signatures and keys are never logged.
 */
function logRefusal(
	status: string,
	input: z.infer<typeof PersonalAgentSessionRequestSchema>,
	audiences: readonly string[],
	stage: "proof" | "continuity" = "proof",
) {
	const token = input.sessionToken ?? "";
	const header = jwtSegment(token, 0);
	const claims = jwtSegment(token, 1);
	const target = new URL(input.url);
	target.search = "";
	target.hash = "";
	const str = (value: unknown) =>
		typeof value === "string" ? value.slice(0, 300) : null;
	console.log(
		JSON.stringify({
			_tr: "personal_agent_session_refused",
			status,
			stage,
			organizationId: input.organizationId,
			hasToken: token.length > 0,
			version: input.version,
			typ: str(header.typ),
			alg: str(header.alg),
			hasDelegation: typeof header.poppy_dlg === "string",
			iss: str(claims.iss),
			aud: str(claims.aud),
			expectedAud: audiences[0],
			acceptedAudiences: audiences,
			htu: str(claims.htu),
			expectedHtu: target.href,
			htm: str(claims.htm),
			expectedHtm: input.method,
			iatSkewSeconds:
				typeof claims.iat === "number"
					? Math.round(Date.now() / 1000 - claims.iat)
					: null,
			hasAth: claims.ath !== undefined,
		}),
	);
}

/**
 * A public app listed by its organization is a signed-out protocol entry.
 * An authenticated app keeps the existing OAuth gates and does not acquire a
 * signed-out path merely because its organization publishes discovery.
 */
async function loadPublicPoppyEntry(
	db: DbClient,
	input: { appId: string; organizationId: string },
) {
	const app = await getAppByIdForOrganization(
		db,
		input.appId,
		input.organizationId,
	);
	const organization = await getOrganizationById(db, input.organizationId);
	const config = PersonalAgentDiscoveryConfigSchema.safeParse(
		organization?.metadata?.personalAgentProtocol,
	);
	if (
		!app ||
		app.visibility === "disabled" ||
		app.metadata?.mcpConfig?.authMode !== "public" ||
		!organization?.features?.os ||
		isOrganizationOffboarding(organization.metadata) ||
		!config.success
	)
		return null;
	return config.data;
}

/** The sign-in metadata a public MCP server publishes for its exact address. */
export async function personalAgentResource(
	db: DbClient,
	env: Pick<CloudflareEnv, "API_URL">,
	input: { appId: string; organizationId: string; hostname: string },
) {
	const policy = await loadPublicPoppyEntry(db, input);
	const authorizationServer = poppyIssuerUrl(env.API_URL, input.organizationId);
	if (
		!policy ||
		!authorizationServer ||
		new URL(policy.mcpUrl).hostname !== input.hostname.toLowerCase()
	)
		return null;
	return {
		resource: policy.mcpUrl,
		authorizationServer,
		scopes: [POPPY_SCOPES.mcp],
	};
}

/** Verifies the request before persisting continuity. */
export async function verifySignedOutPersonalAgentSession(
	db: DbClient,
	input: z.infer<typeof PersonalAgentSessionRequestSchema>,
	env: IdentityHostEnv,
	requiredScope: PoppyScope = POPPY_SCOPES.mcp,
) {
	const policy = await loadPublicPoppyEntry(db, input);
	if (!policy) return { status: "not_configured" as const };
	const target = new URL(input.url);
	const endpoint = new URL(policy.mcpUrl);
	if (
		target.origin !== endpoint.origin ||
		!(
			target.pathname === endpoint.pathname ||
			target.pathname.startsWith(`${endpoint.pathname.replace(/\/$/, "")}/`)
		)
	)
		return { status: "not_configured" as const };
	const operationTools = Object.keys(policy.operations?.tools ?? {});
	const listed = operationTools.length ? { operationTools } : {};
	// Poppy 1.0 lets an MCP server serve signed-out calls that use no Session
	// claims; they get their own bucket and are never attributed to an agent.
	if (
		input.sessionToken === null &&
		input.version === null &&
		input.accessToken === undefined &&
		policy.unidentifiedVisitors === "allow"
	) {
		const allowed = await consumePersonalAgentClientRate(db, {
			organizationId: input.organizationId,
			clientId: UNIDENTIFIED_RATE_BUCKET,
			now: Date.now(),
			limit: policy.requestsPerMinute ?? 60,
		});
		return allowed
			? { status: "unidentified" as const, ...listed }
			: { status: "rate_limited" as const };
	}
	const domain = `https://${policy.domain.toLowerCase()}`;
	const issuer = poppyIssuerUrl(env.API_URL, input.organizationId);
	// Existing signed-out agents use the company domain as their audience.
	const audiences = issuer ? [issuer, domain] : [domain];
	let accessToken:
		| (Awaited<ReturnType<typeof verifyPersonalAgentAccessToken>> & {
				value: string;
		  })
		| undefined;
	if (input.accessToken !== undefined) {
		if (!issuer || !input.accessToken || !env.SECRETS_MASTER_KEY)
			return { status: "invalid_token" as const };
		// Poppy 1.0 section 7: a token for the MCP server works only at its exact
		// address. Tasks, feedback and conversations take the default token.
		const resource =
			target.pathname.replace(/\/$/, "") ===
			endpoint.pathname.replace(/\/$/, "")
				? policy.mcpUrl
				: domain;
		try {
			const token = await verifyPersonalAgentAccessToken(
				env.SECRETS_MASTER_KEY,
				{ issuer, resources: [resource] },
				{ token: input.accessToken, resource },
			);
			accessToken = { ...token, value: input.accessToken };
		} catch {
			return { status: "invalid_token" as const };
		}
	}
	try {
		const headers = new Headers();
		if (input.sessionToken !== null)
			headers.set("Poppy-Session", input.sessionToken);
		if (input.version !== null) headers.set("Poppy-Version", input.version);
		if (accessToken)
			headers.set("Authorization", `Bearer ${accessToken.value}`);
		const session = await verifierFor(env)({
			request: new Request(input.url, { method: input.method, headers }),
			audience: accessToken && issuer ? issuer : audiences,
			policy,
			...(accessToken ? { accessToken } : {}),
		});
		const now = Date.now();
		// Disconnecting an agent ends its access tokens before they expire.
		if (
			accessToken &&
			!(await recordPersonalAgentGrantUse(db, {
				organizationId: input.organizationId,
				id: accessToken.grantId,
				userId: accessToken.subject,
				clientId: accessToken.clientId,
				now,
			}))
		)
			return {
				status: "invalid_token" as const,
				verifiedClientId: session.clientId,
			};
		if (accessToken && !accessToken.scope.split(" ").includes(requiredScope))
			return {
				status: "insufficient_scope" as const,
				verifiedClientId: session.clientId,
			};
		if (
			!(await consumePersonalAgentClientRate(db, {
				organizationId: input.organizationId,
				clientId: session.clientId,
				now,
				limit: policy.requestsPerMinute ?? 60,
			}))
		)
			return {
				status: "rate_limited" as const,
				verifiedClientId: session.clientId,
			};
		const status = await continuePersonalAgentSession(db, {
			organizationId: input.organizationId,
			...session,
			now,
		});
		if (status !== "started" && status !== "accepted") {
			logRefusal(status, input, audiences, "continuity");
			return { status, verifiedClientId: session.clientId };
		}
		return {
			status: "accepted" as const,
			identity: session,
			...(status === "started" ? { sessionCreated: true } : {}),
			...listed,
			...(operationTools.length && accessToken
				? { accountSubject: accessToken.subject }
				: {}),
		};
	} catch (error) {
		if (error instanceof PersonalAgentSessionFailure) {
			logRefusal(error.code, input, audiences);
			return { status: error.code };
		}
		// DB and service failures must remain retryable upstream failures, not a
		// claim that a valid agent's cryptographic proof was wrong.
		throw error;
	}
}
