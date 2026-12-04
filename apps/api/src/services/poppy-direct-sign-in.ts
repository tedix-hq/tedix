import { createPersonalAgentIdentityResolver } from "@tedix/auth/personal-agent-identity";
import {
	mintPersonalAgentAuthorizationCode,
	openPersonalAgentConsent,
	sealPersonalAgentConsent,
} from "@tedix/auth/personal-agent-issuer";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import * as z from "zod";
import { poppyAgentIdentityDocuments } from "./poppy-agent-identity";
import {
	claimPoppyProof,
	poppyDirectSignInScopes,
	type PoppyIssuerContext,
} from "./poppy-issuer";

const CONSENT_LIFETIME = 10 * 60;
const LOOPBACK = /^(http:\/\/(?:127\.0\.0\.1|\[::1\]))(?::[0-9]+)?(?=[/?]|$)/;

const consentRequestSchema = z.object({
	jti: z.string(),
	exp: z.number(),
	sub: z.string().optional(),
	clientId: z.string(),
	clientName: z.string().optional(),
	redirectUri: z.string(),
	state: z.string().optional(),
	codeChallenge: z.string(),
	scopes: z.array(z.string()),
	scopeDescriptionsHash: z.string(),
	resources: z.array(z.string()),
});
type ConsentRequest = z.infer<typeof consentRequestSchema>;

function scopeDescriptions(scopes: Record<string, string>, names: string[]) {
	return names.map((name) =>
		Object.hasOwn(scopes, name) ? scopes[name] : undefined,
	);
}

function matchesCallback(
	clientId: string,
	registered: string,
	requested: string,
) {
	const url = URL.parse(requested);
	if (!url || url.username || url.password || requested.includes("#"))
		return false;
	if (url.protocol === "https:") {
		return (
			url.hostname === new URL(clientId).hostname && registered === requested
		);
	}
	return (
		LOOPBACK.test(registered) &&
		LOOPBACK.test(requested) &&
		registered.replace(LOOPBACK, "$1") === requested.replace(LOOPBACK, "$1")
	);
}

function callback(
	issuer: string,
	redirectUri: string,
	state: string | null | undefined,
	response: { code: string } | { error: string },
) {
	const url = new URL(redirectUri);
	for (const name of [
		"code",
		"error",
		"error_description",
		"error_uri",
		"state",
		"iss",
	]) {
		url.searchParams.delete(name);
	}
	url.searchParams.set("iss", issuer);
	if (state != null) url.searchParams.set("state", state);
	for (const [name, value] of Object.entries(response))
		url.searchParams.set(name, value);
	return url.href;
}

let resolveClient:
	| ReturnType<typeof createPersonalAgentIdentityResolver>
	| undefined;

export async function beginPoppyDirectSignIn(
	env: CloudflareEnv,
	{ issuer, organizationId, policy }: PoppyIssuerContext,
	query: URLSearchParams,
): Promise<{ location: string } | { error: string }> {
	if (!policy.directSignIn) return { error: "unauthorized_client" };
	for (const name of [
		"client_id",
		"redirect_uri",
		"state",
		"scope",
		"response_type",
		"code_challenge",
		"code_challenge_method",
		"prompt",
	]) {
		if (query.getAll(name).length > 1) return { error: "invalid_request" };
	}
	const clientId = query.get("client_id");
	const redirectUri = query.get("redirect_uri");
	const state = query.get("state");
	if (!clientId || !redirectUri || (state?.length ?? 0) > 512) {
		return { error: "invalid_request" };
	}
	resolveClient ??= createPersonalAgentIdentityResolver(
		poppyAgentIdentityDocuments(env),
	);
	const identity = await resolveClient(clientId, undefined, policy).catch(
		() => null,
	);
	if (!identity) return { error: "invalid_client" };
	if (
		!identity.metadata.redirectUris.some((uri) =>
			matchesCallback(clientId, uri, redirectUri),
		)
	) {
		return { error: "invalid_request" };
	}
	const fail = (error: string) => ({
		location: callback(issuer.issuer, redirectUri, state, { error }),
	});
	if (query.get("response_type") !== "code")
		return fail("unsupported_response_type");
	const codeChallenge = query.get("code_challenge") ?? "";
	const prompt = query.get("prompt");
	if (
		query.get("code_challenge_method") !== "S256" ||
		!/^[A-Za-z0-9_-]{43}$/.test(codeChallenge) ||
		(prompt !== null && prompt !== "consent")
	)
		return fail("invalid_request");
	const scopes = [...new Set((query.get("scope") ?? "").split(" "))];
	const descriptions = scopeDescriptions(
		poppyDirectSignInScopes(policy).scopes,
		scopes,
	);
	if (descriptions.some((description) => description === undefined))
		return fail("invalid_scope");
	const resources = [...new Set(query.getAll("resource"))];
	if (resources.some((resource) => !issuer.resources.includes(resource)))
		return fail("invalid_target");
	const request: ConsentRequest = {
		jti: crypto.randomUUID(),
		exp: Math.floor(Date.now() / 1000) + CONSENT_LIFETIME,
		clientId,
		clientName: identity.metadata.clientName,
		redirectUri,
		state: state ?? undefined,
		codeChallenge,
		scopes,
		scopeDescriptionsHash: await sha256Hex(JSON.stringify(descriptions)),
		resources,
	};
	const url = new URL("/oauth/consent", env.OS_URL);
	url.searchParams.set("poppy_org", organizationId);
	url.searchParams.set(
		"poppy_request",
		await sealPersonalAgentConsent(
			env.SECRETS_MASTER_KEY,
			issuer.issuer,
			request,
		),
	);
	return { location: url.href };
}

export async function readPoppyConsent(
	env: CloudflareEnv,
	{ issuer, policy }: PoppyIssuerContext,
	token: string,
) {
	const parsed = consentRequestSchema.safeParse(
		await openPersonalAgentConsent(
			env.SECRETS_MASTER_KEY,
			issuer.issuer,
			token,
		),
	);
	if (!parsed.success || !policy.directSignIn) return null;
	const request = parsed.data;
	const descriptions = scopeDescriptions(
		poppyDirectSignInScopes(policy).scopes,
		request.scopes,
	);
	if (
		policy.blockedClientIds?.includes(request.clientId) ||
		(policy.allowedClientIds &&
			!policy.allowedClientIds.includes(request.clientId)) ||
		request.resources.some(
			(resource) => !issuer.resources.includes(resource),
		) ||
		!descriptions.every((description) => description !== undefined) ||
		(await sha256Hex(JSON.stringify(descriptions))) !==
			request.scopeDescriptionsHash
	)
		return null;
	return { ...request, descriptions };
}

export async function previewPoppyConsent(
	env: CloudflareEnv,
	context: PoppyIssuerContext,
	{ descriptions, ...request }: ConsentRequest & { descriptions: string[] },
	subject: string,
) {
	return {
		organization: context.organizationName,
		clientId: request.clientId,
		clientName: request.clientName ?? new URL(request.clientId).hostname,
		scopes: descriptions,
		decisionToken: await sealPersonalAgentConsent(
			env.SECRETS_MASTER_KEY,
			context.issuer.issuer,
			{
				...request,
				sub: subject,
			},
		),
	};
}

export async function decidePoppyConsent(
	env: CloudflareEnv,
	context: PoppyIssuerContext,
	request: ConsentRequest,
	subject: string,
	approved: boolean,
) {
	if (request.sub !== subject) return null;
	const { issuer } = context;
	const response = approved
		? {
				code: await mintPersonalAgentAuthorizationCode(
					env.SECRETS_MASTER_KEY,
					issuer,
					{
						subject,
						clientId: request.clientId,
						redirectUri: request.redirectUri,
						codeChallenge: request.codeChallenge,
						scope: request.scopes.join(" "),
						resources: request.resources,
					},
				),
			}
		: { error: "access_denied" };
	if (!(await claimPoppyProof(context, ["consent", request.jti], request.exp)))
		return null;
	return callback(issuer.issuer, request.redirectUri, request.state, response);
}
