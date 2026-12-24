import { VerifySignedHumanMcpGrantInputSchema } from "@tedix/api-contract/schemas/mcp-grant";
import {
	effectiveProviders,
	modelPayer,
} from "@tedix/api-contract/utils/runner-provider-resolution";
import { validateToken } from "@tedix/auth/jwt";
import { hasResourceAudience } from "@tedix/auth/resource-audience";
import { extractJwtScopes } from "@tedix/auth/types";
import { coreDb, isD1CoreStore } from "@tedix/db/core-store/scope";
import { d1ClientFactory } from "@tedix/db/d1-client-factory";
import { getMcpConsentResource } from "@tedix/db/queries/mcp-consent/verification";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import { verifyHumanMcpGrant } from "../lib/human-mcp-grant-verify";
import { buildModelCatalogProjection } from "../services/model-catalog-projection";

const scope = "inference.invoke";
const protocolScopes = new Set([
	"openid",
	"offline_access",
	"profile",
	"email",
]);
const headers = { "Cache-Control": "private, no-store" };

function refuse(status: number, code: string) {
	return Response.json(
		{ error: { type: code, code, message: code.replaceAll("_", " ") } },
		{
			status,
			headers:
				status === 401
					? { ...headers, "WWW-Authenticate": `Bearer scope="${scope}"` }
					: headers,
		},
	);
}

type MemberInferenceContext = {
	db: ReturnType<typeof coreDb>;
	env: CloudflareEnv;
	organizationId: string;
};

export async function withAuthorizedMemberInference(
	request: Request,
	env: CloudflareEnv,
	handle: (context: MemberInferenceContext) => Promise<Response>,
) {
	const resourceUrl = new URL("/v1", env.API_URL).href;
	const token = /^Bearer ([^\s,]+)$/i.exec(
		request.headers.get("authorization") ?? "",
	)?.[1];
	if (!token) return refuse(401, "inference_token_required");
	const claims = await validateToken(token, {
		projectId: env.DESCOPE_PROJECT_ID,
		baseUrl: env.DESCOPE_BASE_URL,
		audience: resourceUrl,
	}).catch(() => null);
	if (
		!claims ||
		claims.token_type !== "access_token" ||
		!hasResourceAudience(claims, resourceUrl)
	)
		return refuse(401, "invalid_inference_token");
	const capabilities = extractJwtScopes(claims).filter(
		(name) => !protocolScopes.has(name),
	);
	if (capabilities.length !== 1 || capabilities[0] !== scope)
		return refuse(403, "inference_only_grant_required");
	const db = isD1CoreStore(env)
		? d1ClientFactory().createDbSession(env.DB, null, "first-primary").db
		: coreDb(env);
	const resource = await getMcpConsentResource(db, { resourceUrl });
	if (!resource) return refuse(503, "inference_resource_unavailable");
	const grant = VerifySignedHumanMcpGrantInputSchema.safeParse({
		descopeUserId: claims.sub,
		clientId: claims.azp,
		consentId: claims.dci,
		mcpServerId: resource.metadata?.mcpConfig?.descopeResourceId,
		tokenScopes: capabilities,
		selectedTenantIds: claims.tedixSelectedOrganizations,
		consentRevision: claims.tedixConsentRevision,
		supportsConsentScopeCeiling: true,
	});
	if (!grant.success || grant.data.selectedTenantIds.length !== 1)
		return refuse(403, "single_organization_grant_required");
	const decision = await verifyHumanMcpGrant(db, env, grant.data, {
		liveResourceUrl: resourceUrl,
	});
	if (!decision.allowed) {
		const unavailable = [
			"provider_unavailable",
			"provider_timeout",
			"grant_store_busy",
		].includes(decision.reason);
		return refuse(
			unavailable ? 503 : 403,
			unavailable ? "grant_check_unavailable" : "inference_access_denied",
		);
	}
	const [org] = decision.organizations;
	if (
		!org ||
		decision.organizations.length !== 1 ||
		org.descopeTenantId !== grant.data.selectedTenantIds[0] ||
		!decision.effectiveScopes?.includes(scope)
	)
		return refuse(403, "inference_access_denied");
	const target = request.headers.get("X-Tedix-Organization");
	if (
		target !== null &&
		target !== org.organizationId &&
		target !== org.descopeTenantId
	)
		return refuse(403, "organization_mismatch");
	return handle({ db, env, organizationId: org.organizationId });
}

export async function listMemberInferenceModels({
	db,
	env,
	organizationId,
}: MemberInferenceContext) {
	const [catalog, policy] = await Promise.all([
		buildModelCatalogProjection({
			db,
			env,
			organizationId,
			tedi: null,
			includeDenied: false,
		}),
		getOrganizationRunnerPolicy(db, organizationId),
	]);
	const providers = effectiveProviders(policy);
	const data = catalog.models
		.filter(
			(entry) =>
				entry.selectable &&
				entry.governance.routingMode === "fixed" &&
				["azure-openai", "aws-bedrock", "google-vertex"].includes(
					entry.provider,
				) &&
				!(
					policy?.tedixCredits === "off" &&
					modelPayer(providers, entry) === "tedix"
				),
		)
		.map((entry) => ({
			id: entry.ref,
			object: "model",
			created: 0,
			owned_by: entry.provider,
		}));
	return Response.json({ object: "list", data }, { headers });
}
