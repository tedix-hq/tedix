import { resolveRequestPersonalCredential } from "../../../services/personal-request-authority";
import { PERSONAL_ACCOUNT_HOME_CHAT_ONLY } from "@tedix/api-contract/schemas/personal-resource-delegations";
import { ORPCError } from "@orpc/server";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	withAuthorization,
	withConnectionCredentialResolutionAuthority,
} from "../../orpc-authorization";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { isPlatformPrincipal } from "@tedix/auth/types";
import {
	type CredentialPreference,
	type CredentialScope,
} from "./connection-candidates";
import { resolveTediTenantId } from "./connection-tenant-resolution";
import { mcpOrAuthOs, resolveCredentialChain } from "./policy-resolution";
import { resolveAdmittedPersonalResourceCredential } from "./tedi-delegated-credential";
import { resolveTediOwnerUserId } from "./tedi-owner-resolution";

export const fetchTediToken = mcpOrAuthOs.fetchTediToken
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
				tediId: string;
				providerId: string;
				connectionInstanceId?: string;
				scopes?: string[];
				scope?: CredentialScope;
				preference?: CredentialPreference;
				userId?: string;
				delegatedToolUse?: { appId: string; arguments: JsonValue };
			};
			context: BaseContext;
		}) => {
			const { descopeTenantId, organizationId } = await resolveTediTenantId(
				context,
				input.tediId,
			);

			const delegated = await resolveAdmittedPersonalResourceCredential(
				context,
				input,
				organizationId,
			);
			if (delegated) return delegated;
			if (
				context.tediId &&
				(input.scope === "user" || input.scope === "hybrid")
			) {
				const personal = await resolveRequestPersonalCredential(context, {
					...input,
					organizationId,
					appId: input.delegatedToolUse?.appId,
				});
				if (personal) return personal;
			}
			if (context.tediId && input.scope === "user")
				throw createError(
					ErrorCodes.FORBIDDEN,
					`${PERSONAL_ACCOUNT_HOME_CHAT_ONLY}, or through a resource the owner shared with this run.`,
				);
			// A hybrid app may serve a tedi only through the organization's own
			// connection: without an admitted personal-resource envelope (handled
			// above) no caller- or owner-personal credential may enter a tedi run,
			// so resolve the tenant target alone and never reach the user hops.
			if (context.tediId && input.scope === "hybrid") {
				try {
					return await resolveCredentialChain(context, {
						organizationId,
						descopeTenantId,
						providerId: input.providerId,
						connectionInstanceId: input.connectionInstanceId,
						delegatedToolUse: input.delegatedToolUse,
						scopes: input.scopes,
						scope: "tenant",
					});
				} catch (error) {
					if (
						error instanceof ORPCError &&
						error.code === ErrorCodes.NOT_FOUND &&
						!error.message.includes("has been retired")
					)
						throw createError(
							ErrorCodes.FORBIDDEN,
							`Background use of ${input.providerId} requires an organization-level (tenant) connection; personal connections are not used without an admitted resource consent.`,
						);
					throw error;
				}
			}

			// `input.userId` selects WHOSE personal credential the chain resolves, and
			// it arrived unvalidated from the request body: resolveTediTenantId above
			// binds the tediId axis, but this second caller-supplied id was not bound
			// at all, so any caller could name another user and receive that user's
			// OAuth token. Same rule this file already applies to
			// Credential resolution rule: you act as yourself unless you are a platform
			// principal (which includes the trusted service-binding edge forwarding an
			// acting user).
			const callerUserId = context.descopeUserId ?? context.user?.sub ?? null;
			const actingUserId = input.userId ?? callerUserId ?? undefined;
			if (
				input.userId &&
				input.userId !== callerUserId &&
				!isPlatformPrincipal(context)
			) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Fetching another user's credential requires platform-admin authority",
				);
			}

			// Resolve tedi owner — adds the Step 2 owner-personal hop to the chain.
			// fetchOrgToken (the tedi-less variant) skips this step.
			const ownerUserId = await resolveTediOwnerUserId(
				context,
				input.tediId,
				organizationId,
			);
			const result = await resolveCredentialChain(context, {
				organizationId,
				descopeTenantId,
				providerId: input.providerId,
				connectionInstanceId: input.connectionInstanceId,
				delegatedToolUse: input.delegatedToolUse,
				scopes: input.scopes,
				scope: input.scope,
				preference: input.preference,
				callerUserId: actingUserId,
				ownerUserId,
			});
			console.log(
				`[Connections] Fetched tedi token: providerId=${input.providerId} tediId=${input.tediId} tenantId=${descopeTenantId} scope=${input.scope ?? "tenant"}`,
			);

			// Compound-credential safety check — see resolveCredentialChain comment block.
			// Detect when DESCOPE_PROJECT_ID:KEY_ID:KEY_SECRET is accidentally stored as
			// a connection token (root cause: storeTediApiKey called with mgmt creds).
			const COMPOUND_TOKEN_RE =
				/^[0-9a-f]{32}:[A-Za-z0-9_-]{8,}:[A-Za-z0-9_-]{16,}$/;
			if (COMPOUND_TOKEN_RE.test(result.accessToken)) {
				console.error(
					`[Connections] CREDENTIAL BUG: accessToken for providerId=${input.providerId} tediId=${input.tediId} ` +
						`looks like Descope management credentials (DESCOPE_PROJECT_ID:KEY_ID:KEY_SECRET) stored as ` +
						`the connection token. Fix: call disconnectTediProvider({appId: "${input.providerId}"}) ` +
						`then storeTediApiKey with the correct API token.`,
				);
			}
			return result;
		},
	);
