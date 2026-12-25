import { ORPCError } from "@orpc/server";
import { resolvePersonalReadApproval } from "./personal-read-approval";
import { getDescopeManagement } from "../../../lib/descope-management";
import {
	AUTHZ,
	withAuthorization,
	withConnectionCredentialResolutionAuthority,
} from "../../orpc-authorization";
import {
	type BaseContext,
	ErrorCodes,
	createError,
	createUnavailableError,
	createReasonedError,
} from "../../orpc";
import { ConnectionTokenLookupError } from "@tedix/auth/connection-token-errors";
import { fetchConnectionToken } from "@tedix/auth/connections";
import { fetchConnectionTokenByScopes } from "@tedix/auth/connection-token-scopes";
import {
	getOrganizationByDescopeId,
	getOrganizationById,
} from "@tedix/db/queries/organizations/records";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { requireOrgId } from "../../org-scope";
import {
	type CredentialPreference,
	type CredentialScope,
} from "./connection-candidates";
import { requireUserId } from "./connection-tenant-resolution";
import {
	authedOs,
	mcpOrAuthOs,
	resolveCredentialChain,
} from "./policy-resolution";
import { disconnectProviderHandler } from "./disconnect-provider";

/**
 * Disconnect a user's connection to a provider.
 *
 * Deletes stored OAuth tokens via the Descope management API.
 * Token deletion cannot be undone.
 */
export const disconnectProvider = authedOs.disconnectProvider
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler permits a signed-in member to remove only their own user-scoped OAuth credential and separately requires integration administration for tenant credentials.",
			},
			"apps:write",
		),
	)
	.handler(disconnectProviderHandler);

/**
 * Fetch a fresh access token for a connected provider.
 *
 * Calls Descope's outboundApplication.fetchToken() (or fetchTokenByScopes()
 * when scopes are specified) to retrieve a current OAuth access token.
 * Descope handles refresh token rotation automatically.
 */
export const fetchToken = authedOs.fetchToken.use(AUTHZ.platformAdmin).handler(
	async ({
		input,
		context,
	}: {
		input: {
			providerId: string;
			scopes?: string[];
		};
		context: BaseContext;
	}) => {
		requireOrgId(context);
		const userId = requireUserId(context);
		const client = getDescopeManagement(context.env, true);
		let token: Awaited<ReturnType<typeof fetchConnectionToken>> | null;
		try {
			token =
				input.scopes && input.scopes.length > 0
					? await fetchConnectionTokenByScopes(
							client,
							input.providerId,
							userId,
							input.scopes,
						)
					: await fetchConnectionToken(client, input.providerId, userId);
		} catch (error) {
			if (!(error instanceof ConnectionTokenLookupError)) throw error;
			throw createUnavailableError(
				"token_vault_lookup_failed",
				error.message,
				error.lookupKind,
			);
		}
		if (!token) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				`No active connection found for provider ${input.providerId}. User may need to connect first.`,
			);
		}
		if (!token.accessToken) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Token retrieval succeeded but access token is empty. The connection may need to be re-established.",
			);
		}
		console.log(
			`[Connections] Fetched token: providerId=${input.providerId} userId=${userId}`,
		);
		return {
			accessToken: token.accessToken,
			expiresAt: token.expiresAt ?? undefined,
			scopes: token.scopes ?? undefined,
		};
	},
);

/**
 * Org/user credential lookup — no tedi required.
 *
 * Use when the caller is a human user (or any non-tedi context) and the
 * resolution doesn't need the tedi-owner-personal hop (Step 2 of the full
 * chain). Required for orgs that haven't created a tedi yet — the previous
 * "find any tedi to use as proxy" hop fails for tedi-less orgs.
 */
export const fetchOrgToken = mcpOrAuthOs.fetchOrgToken
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The credential-specific guard below preserves platform-only direct user access and validates MCP actor provenance.",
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
			input: {
				organizationId: string;
				delegatedToolUse?: {
					appId: string;
					arguments: JsonValue;
				};
				connectionInstanceId?: string;
				requireExactAccount?: true;
				includeAccountRevision?: true;
				providerId: string;
				scopes?: string[];
				scope?: CredentialScope;
				preference?: CredentialPreference;
				userId?: string;
				label?: string;
			};
			context: BaseContext;
		}) => {
			// Accept either D1 UUID or Descope tenant id ("org_<slug>", "personal_<id>",
			// "T<id>") — the MCP edge passes the JWT's tenant claim verbatim from
			// callerIdentity, which is the Descope-id shape for human OAuth users.
			// Same translation pattern as `apps/api/src/rpc/orpc.ts` withAuth
			// service-binding header.
			const looksLikeDescopeTenantId = /^(org_|personal_|T\d)/.test(
				input.organizationId,
			);
			const org = looksLikeDescopeTenantId
				? await getOrganizationByDescopeId(context.db, input.organizationId)
				: await getOrganizationById(context.db, input.organizationId);
			if (!org) {
				throw createReasonedError(
					ErrorCodes.NOT_FOUND,
					"org_not_found",
					`Organization ${input.organizationId} not found`,
				);
			}

			// Org access check: caller's resolved orgId must match the target's
			// canonical D1 UUID, unless service-binding (trusted) or platform-admin.
			if (
				context.organizationId &&
				context.organizationId !== org.id &&
				context.authType !== "service-binding"
			) {
				throw createReasonedError(
					ErrorCodes.FORBIDDEN,
					"org_access_mismatch",
					"Organization access denied for this resource",
				);
			}
			if (!org.descopeTenantId) {
				throw createReasonedError(
					ErrorCodes.INTERNAL_SERVER_ERROR,
					"org_tenant_missing",
					"Organization does not have a Descope tenant configured",
				);
			}
			try {
				return await resolveCredentialChain(context, {
					organizationId: org.id,
					descopeTenantId: org.descopeTenantId,
					providerId: input.providerId,
					scopes: input.scopes,
					connectionInstanceId: input.connectionInstanceId,
					requireExactAccount: input.requireExactAccount,
					includeAccountRevision: input.includeAccountRevision,
					delegatedToolUse: input.delegatedToolUse,
					scope: input.scope,
					preference: input.preference,
					callerUserId: input.userId,
					label: input.label,
					// no ownerUserId — this endpoint skips the tedi-owner step by design
				});
			} catch (error) {
				if (
					error instanceof ORPCError &&
					error.code === ErrorCodes.FORBIDDEN &&
					error.message.startsWith("Not granted for this connection.") &&
					input.scope === "user" &&
					input.requireExactAccount &&
					input.connectionInstanceId
				) {
					const approved = await resolvePersonalReadApproval(context, {
						...input,
						organizationId: org.id,
						organizationSlug: org.slug,
						connectionInstanceId: input.connectionInstanceId,
					});
					if (approved) return approved;
				}
				throw error;
			}
		},
	);
