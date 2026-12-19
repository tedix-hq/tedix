import { isPlatformPrincipal } from "@tedix/auth/types";
import { getOrgSecret } from "@tedix/db/queries/organization-secrets";
import { decryptSecret } from "@tedix/db/utils/secrets-encryption";
import { getPolicyPackById } from "@tedix/db/queries/control-plane/definitions";
import {
	getOrganizationByDescopeId,
	getOrganizationById,
} from "@tedix/db/queries/organizations/records";
import {
	TOOL_GATEWAY_DEFINITION_KEY,
	TOOL_GATEWAY_POLICY_SLUG,
	parseToolGatewayPolicy,
} from "@tedix/api-contract/schemas/tool-gateway";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import {
	withAuthorization,
	withConnectionCredentialResolutionAuthority,
} from "../../orpc-authorization";
import { resolveServiceBindingOrganizationId } from "../../forwarded-mcp-user";
import { mcpOrAuthOs } from "./policy-resolution";

/**
 * Release the organization secret a pinned `tool-gateway` revision names.
 * The MCP edge resolves the org's gateway policy through
 * `mcpGovernance/resolveToolGateway`, pins its revisionId, then asks for the
 * credential of exactly that revision — re-read here so the reference can
 * never name a secret outside the resolved policy.
 *
 * The forwarded organization must own the pinned revision: an edge caller can
 * never reach another tenant's gateway credential (Work 464d6b8c).
 */
export const resolveToolGatewaySecret = mcpOrAuthOs.resolveToolGatewaySecret
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The credential-specific guard below preserves platform-only direct access and validates MCP actor provenance; the handler additionally binds the forwarded organization to the pinned revision's owner.",
			},
			"connections.read",
		),
	)
	.use(withConnectionCredentialResolutionAuthority)
	.handler(
		async ({
			input,
			context,
		}: {
			input: { organizationId: string; revisionId: string };
			context: BaseContext;
		}) => {
			const isPlatform = isPlatformPrincipal(context);
			const callerOrganizationId = isPlatform
				? undefined
				: (context.organizationId ??
					(await resolveServiceBindingOrganizationId(context)));

			// Accept either D1 UUID or Descope tenant id ("org_<slug>",
			// "personal_<id>", "T<id>") — same translation as fetchOrgToken.
			const org = /^(org_|personal_|T\d)/.test(input.organizationId)
				? await getOrganizationByDescopeId(context.db, input.organizationId)
				: await getOrganizationById(context.db, input.organizationId);
			if (!org || (!isPlatform && callerOrganizationId !== org.id))
				throw createError(
					ErrorCodes.NOT_FOUND,
					isPlatform
						? `Organization ${input.organizationId} not found`
						: "Organization not found",
				);
			const organizationId = org.id;

			const pack = await getPolicyPackById(context.db, input.revisionId);
			if (
				!pack ||
				pack.slug !== TOOL_GATEWAY_POLICY_SLUG ||
				pack.scope !== "organization" ||
				pack.organizationId !== organizationId
			)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Tool gateway revision not found for this organization",
				);
			const policy = parseToolGatewayPolicy(
				(pack.definition as Record<string, unknown> | null)?.[
					TOOL_GATEWAY_DEFINITION_KEY
				],
			);
			if (!policy) {
				console.error(
					"[Connections] Pinned tool gateway policy does not parse",
					{
						revisionId: input.revisionId,
					},
				);
				throw createError(
					ErrorCodes.CONFLICT,
					"Pinned tool gateway policy does not parse",
				);
			}

			const masterKey = context.env.SECRETS_MASTER_KEY;
			if (!masterKey)
				throw createError(
					ErrorCodes.INTERNAL_SERVER_ERROR,
					"Organization secret storage is not configured",
				);
			const secret = await getOrgSecret(
				context.db,
				organizationId,
				policy.auth.credentialRef,
			);
			if (!secret)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Tool gateway credential not found",
				);
			const credential = await decryptSecret(
				masterKey,
				organizationId,
				secret.encryptedValue,
			);
			return { credential };
		},
	);
