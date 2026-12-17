import { ORPCError } from "@orpc/server";
import { resolvePersonalReadApproval } from "./personal-read-approval";
import { disableProviderEventSubscriptionsByConnection } from "@tedix/db/queries/provider-events";
import { getDescopeManagement } from "../../../lib/descope-management";
import {
	AUTHZ,
	withAuthorization,
	withConnectionCredentialResolutionAuthority,
	userHoldsPermission,
} from "../../orpc-authorization";
import {
	type BaseContext,
	ErrorCodes,
	createError,
	createUnavailableError,
	createReasonedError,
} from "../../orpc";
import { ConnectionTokenLookupError } from "@tedix/auth/connection-token-errors";
import { deleteConnectionTokens } from "@tedix/auth/connection-token-uploads";
import {
	fetchConnectionToken,
	fetchTenantConnectionToken,
} from "@tedix/auth/connections";
import {
	fetchPersonalConnectionToken,
	fetchNamedTenantConnectionToken,
} from "@tedix/auth/named-connection-tokens";
import { fetchConnectionTokenByScopes } from "@tedix/auth/connection-token-scopes";
import { deleteTenantTokens } from "@tedix/auth/connection-providers";
import {
	getOrganizationByDescopeId,
	getOrganizationById,
} from "@tedix/db/queries/organizations";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { requireOrgId } from "../../org-scope";
import {
	getConnectionInstance,
	listConnectionInstances,
	clearConnectionGrants,
} from "@tedix/db/queries/connection-instances";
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
import { connectionOwner } from "./connection-instances";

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
	.handler(
		async ({
			input,
			context,
		}: {
			input: {
				appId: string;
				tokenScope: "tenant" | "user";
				connectionInstanceId?: string;
			};
			context: BaseContext;
		}) => {
			const orgId = requireOrgId(context);
			const userId = requireUserId(context);
			const requiredPermission =
				input.tokenScope === "user" ? "apps:read" : "integrations:manage";
			if (!userHoldsPermission(context, requiredPermission)) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					`Insufficient permissions. Required: ${requiredPermission}`,
				);
			}
			const client = getDescopeManagement(context.env, true);
			const owner = connectionOwner(context, input.tokenScope);
			const org =
				input.tokenScope === "tenant"
					? await getOrganizationById(context.db, orgId)
					: null;
			if (
				input.connectionInstanceId &&
				input.tokenScope === "tenant" &&
				!org?.descopeTenantId
			)
				throw createUnavailableError(
					"disconnect_tenant_id_missing",
					"Organization account verification is unavailable",
				);

			const fetchSelected = (id: string) =>
				input.tokenScope === "user"
					? fetchPersonalConnectionToken(context.env, {
							appId: input.appId,
							userId,
							externalIdentifier: `tedix_${id}`,
						})
					: org?.descopeTenantId
						? fetchNamedTenantConnectionToken(context.env, {
								appId: input.appId,
								tenantId: org.descopeTenantId,
								externalIdentifier: `tedix_${id}`,
							})
						: Promise.resolve(null);
			{
				if (input.connectionInstanceId) {
					const instance = await getConnectionInstance(
						context.db,
						owner,
						input.connectionInstanceId,
						input.appId,
					);
					if (!instance)
						throw createError(ErrorCodes.NOT_FOUND, "Account not found");
					await disableProviderEventSubscriptionsByConnection(
						context.db,
						owner,
						instance.id,
					);
					// A wrong-account reconnect cannot be used, but its owner must
					// still be able to disconnect that exact slot and recover.
					const current = await fetchSelected(instance.id);
					for (const id of new Set([
						...instance.tokenIds,
						...(current?.id ? [current.id] : []),
					])) {
						const response =
							await client.management.outboundApplication.deleteTokenById(id);
						if (!response.ok && response.code !== 404)
							throw createUnavailableError(
								"disconnect_known_token_delete_failed",
								"Account disconnect failed; retry to finish",
							);
					}
					// Different historical scope sets can have independent grants.
					// Drain the native selector, never a provider-wide user query.
					const seen = new Set(instance.tokenIds);
					if (current?.id) seen.add(current.id);
					for (;;) {
						const remaining = await fetchSelected(instance.id);
						if (!remaining) break;
						if (!remaining.id || seen.has(remaining.id) || seen.size >= 100)
							throw createUnavailableError(
								"disconnect_drain_not_converged",
								"Account disconnect could not be fully verified; retry to finish",
							);
						seen.add(remaining.id);
						const response =
							await client.management.outboundApplication.deleteTokenById(
								remaining.id,
							);
						if (!response.ok && response.code !== 404)
							throw createUnavailableError(
								"disconnect_drained_token_delete_failed",
								"Account disconnect failed; retry to finish",
							);
					}
					await clearConnectionGrants(context.db, owner, instance.id);
				} else if (
					(await listConnectionInstances(context.db, owner)).some(
						(instance) => instance.providerId === input.appId,
					)
				) {
					// A provider-wide delete would also revoke every named account.
					const token =
						input.tokenScope === "user"
							? await fetchConnectionToken(client, input.appId, userId)
							: org?.descopeTenantId
								? await fetchTenantConnectionToken(
										client,
										input.appId,
										org.descopeTenantId,
									)
								: null;
					if (token?.id) {
						const response =
							await client.management.outboundApplication.deleteTokenById(
								token.id,
							);
						if (!response.ok && response.code !== 404)
							throw createUnavailableError(
								"disconnect_default_token_delete_failed",
								"Account disconnect failed",
							);
					}
				} else if (input.tokenScope === "user")
					await deleteConnectionTokens(client, input.appId, userId);
				else {
					if (org?.descopeTenantId) {
						await deleteTenantTokens(client, input.appId, org.descopeTenantId);
					}
				}
			}
			console.log(
				`[Connections] Disconnected provider: appId=${input.appId} userId=${userId} scope=${input.tokenScope}`,
			);
			return {
				success: true as const,
				message: `Provider disconnected (${input.tokenScope} tokens deleted)`,
			};
		},
	);

/**
 * Fetch a fresh access token for a connected provider.
 *
 * Calls Descope's outboundApplication.fetchToken() (or fetchTokenByScopes()
 * when scopes are specified) to retrieve a current OAuth access token.
 * Descope handles refresh token rotation automatically.
 */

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

// =============================================================================
// TEDI-SCOPED HELPERS
// =============================================================================

/**
 * Resolve the Descope tenant ID for a given tedi.
 * Looks up the tedi's organization, then returns the org's descopeTenantId.
 * Also verifies that the authenticated tedi matches the requested tediId (if auth type is "tedi").
 */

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
