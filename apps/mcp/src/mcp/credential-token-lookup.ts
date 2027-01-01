import { hasSkillConsentCredential } from "./tenant-policy-credential";
import { GMAIL_PRIVATE_READ_ENDPOINT } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { OWNER_HOST_SESSION_HEADER } from "@tedix/api-contract/contracts/external-agent-session-schemas";
import { SelectedConnectionCredentialSchema } from "@tedix/api-contract/schemas/connection-credentials";
import { type ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { contentFreeMcpException, createMcpLogger } from "../log";
import {
	credentialLookup,
	credentialLookupTimeout,
	refusedAccountScopes,
	type CredentialFetchResult,
} from "./credential-errors";
import {
	credentialActingUserId,
	connectionToolIdentity,
	credentialDelegationHeaders,
	selectedConnectionInstanceId,
} from "./credential-identity";
import type { ToolExecutionContext } from "./handler-types";
import { summarizeRpcErrorResponse } from "./handler-log-redaction";

const log = createMcpLogger("mcp.tool_handler");

type CredentialScope = "tenant" | "user";
export type CredentialResolutionScope = CredentialScope | "hybrid";
export type CredentialPreference = "user-first" | "tenant-first";

export async function fetchTediConnectionToken(
	ctx: ToolExecutionContext<ToolConfig>,
	tediId: string,
	connectionId: string,
	scope: CredentialResolutionScope,
	authScopes?: string[],
	preference?: CredentialPreference,
	providerArguments?: Record<string, unknown>,
): Promise<CredentialFetchResult> {
	const connectionInstanceId = selectedConnectionInstanceId(ctx);
	const resolvedScope = scope;
	const resolvedScopes = authScopes ?? [];
	const callerUserId = credentialActingUserId(ctx);
	// Read the authoritative vault on every call so revocation and rotation
	// take effect in every isolate without waiting for a local cache TTL.

	try {
		const rpcInput: Record<string, unknown> = {
			tediId,
			providerId: connectionId,
			scope: resolvedScope,
			...(connectionInstanceId ? { connectionInstanceId } : {}),
			delegatedToolUse: {
				appId: connectionToolIdentity(ctx).appId,
				arguments: providerArguments ?? {},
			},
		};
		if (resolvedScope === "hybrid" && preference) {
			rpcInput.preference = preference;
		}
		if (resolvedScopes.length > 0) {
			rpcInput.scopes = resolvedScopes;
		}
		if (callerUserId) {
			rpcInput.userId = callerUserId;
		}

		const orgIdHeader =
			ctx.callerIdentity?.organizationId ?? ctx.app?.organizationId;
		// callerUserId is a claim forwarded in the RPC body (rpcInput.userId);
		// the API's fetchTediToken authz only trusts that claim against an
		// independently-forwarded X-Tedix-Acting-User header (see withAuth in
		// apps/api/src/rpc/orpc.ts) — without it, a delegated tedi run whose
		// caller identity differs from its own tediId (e.g. a kernel/Home
		// delegation, where userId is the delegating human owner) gets rejected
		// as "fetching another user's credential" even when it's the tedi's own
		// owner. Mirrors the existing pattern used for direct Home reads above.
		const headers = credentialDelegationHeaders(ctx);
		if (orgIdHeader) headers["X-Tedix-Org-Id"] = orgIdHeader;
		if (callerUserId) headers["X-Tedix-Acting-User"] = callerUserId;
		const { data, status } = await credentialLookup(
			ctx,
			"connections/fetchTediToken",
			rpcInput,
			headers,
		);

		if (status >= 400) {
			if (status === 404) {
				console.log(
					`[handler] connection token not found for connectionId="${connectionId}" tediId="${tediId}" scope="${resolvedScope}"`,
				);
				return { token: null, status, ...refusedAccountScopes(data) };
			}
			const { summary } = summarizeRpcErrorResponse(data);
			log.error("Connection token lookup failed", {
				event: "handler.credential_lookup_failed",
				appId: ctx.appId,
				toolName: ctx.toolId,
				connectionId,
				tediId,
				status,
				outcome:
					status >= 500
						? "unavailable"
						: status === 401 || status === 403
							? "denied"
							: "invalid",
			});
			return {
				token: null,
				status,
				detail: summary,
				...refusedAccountScopes(data),
			};
		}

		const accessToken =
			isRecord(data) && typeof data.accessToken === "string"
				? data.accessToken
				: null;
		const selection = SelectedConnectionCredentialSchema.safeParse(
			isRecord(data) ? data.selectedCredential : undefined,
		);
		return {
			token: accessToken,
			...(selection.success && accessToken
				? { selectedCredential: selection.data }
				: {}),
		};
	} catch (error) {
		const timedOut = credentialLookupTimeout(ctx, error);
		const detail = error instanceof Error ? error.message : String(error);
		log.error("Connection token lookup threw", {
			event: "handler.credential_lookup_exception",
			appId: ctx.appId,
			toolName: ctx.toolId,
			connectionId,
			tediId,
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
		return timedOut ?? { token: null, detail };
	}
}

/**
 * Fetch a connection token using org identity (no tediId required).
 * Resolves the current vault credential directly through connections.fetchOrgToken.
 */
export async function fetchOrgConnectionToken(
	ctx: ToolExecutionContext<ToolConfig>,
	connectionId: string,
	organizationId: string,
	scope?: CredentialResolutionScope,
	authScopes?: string[],
	preference?: CredentialPreference,
	providerArguments?: Record<string, unknown>,
	verifiedHomeConnection = false,
): Promise<CredentialFetchResult> {
	const connectionInstanceId = selectedConnectionInstanceId(ctx);
	const resolvedScope = scope ?? "tenant";
	const callerUserId = credentialActingUserId(ctx);
	const exactAccount =
		ctx.requestedConnectionInstanceId ??
		(verifiedHomeConnection ? connectionInstanceId : undefined);
	const expectedDefault =
		ctx.requestMeta?.["tedix/expectedDefaultWorkspaceAccount"];

	try {
		// Direct scope-aware credential lookup — no tedi proxy required.
		// `connections.fetchOrgToken` resolves either tenant credentials or the
		// caller's personal credential, matching the explicit tool/app scope.
		const rpcInput: Record<string, unknown> = {
			organizationId,
			providerId: connectionId,
			scope: resolvedScope,
			...(hasSkillConsentCredential(ctx.expectedPolicyCredential) ||
			expectedDefault !== undefined
				? { includeAccountRevision: true }
				: {}),
			...(connectionInstanceId ? { connectionInstanceId } : {}),
			...(exactAccount ? { requireExactAccount: true } : {}),
			delegatedToolUse: {
				appId: connectionToolIdentity(ctx).appId,
				arguments: providerArguments ?? {},
			},
		};
		if (resolvedScope === "hybrid" && preference) {
			rpcInput.preference = preference;
		}
		if (authScopes && authScopes.length > 0) {
			rpcInput.scopes = authScopes;
		}
		if (callerUserId) {
			rpcInput.userId = callerUserId;
		}

		const orgHeaders: Record<string, string> = {
			...credentialDelegationHeaders(ctx),
			"X-Tedix-Org-Id": organizationId,
		};
		if (callerUserId) orgHeaders["X-Tedix-Acting-User"] = callerUserId;
		if (verifiedHomeConnection && callerUserId) {
			// This authority is only forwarded to the one credential lookup.
			orgHeaders["X-Tedix-Tedi-Scopes"] = "connections.execute";
			// A write the person asked for themselves is their own use of their
			// account. One started by an agent still needs the owner's grant.
			const caller = ctx.callerIdentity;
			if (
				caller?.verifiedHomeConnection?.startedByPerson &&
				caller.kernel &&
				caller.authType === "service" &&
				(!caller.tediId || caller.tediId === caller.routingTediId) &&
				!caller.externalAgentPrincipalId &&
				!caller.approvedHomeAgentPrincipalId &&
				!caller.skillRunId &&
				!orgHeaders["X-Tedix-Request-Run-Id"]
			) {
				// Keep the routing tedi on the dispatch, but send only the
				// member as the consumer of this approved connection.
				delete orgHeaders["X-Tedix-Tedi-Id"];
				orgHeaders["X-Tedix-Caller-Type"] = "mcp-edge-personal-owner";
			}
		}
		if (
			ctx.requestedConnectionInstanceId &&
			ctx.callerIdentity?.ownerHostSessionId &&
			ctx.config.transport === "mcp" &&
			ctx.config.mcpServerUrl === GMAIL_PRIVATE_READ_ENDPOINT &&
			ctx.config.mcpToolName &&
			!ctx.config.auth?.clientCredentials
		) {
			orgHeaders[OWNER_HOST_SESSION_HEADER] =
				ctx.callerIdentity.ownerHostSessionId;
			orgHeaders["X-Tedix-Gmail-Read-Tool"] = ctx.config.mcpToolName;
		}
		const { data, status } = await credentialLookup(
			ctx,
			"connections/fetchOrgToken",
			rpcInput,
			orgHeaders,
		);

		if (status >= 400) {
			if (status === 404) {
				console.log(
					`[handler] org connection token not found for connectionId="${connectionId}" orgId="${organizationId}" scope="${resolvedScope}"`,
				);
				return { token: null, status, ...refusedAccountScopes(data) };
			}
			const { summary } = summarizeRpcErrorResponse(data);
			log.warn("Organization connection token lookup failed", {
				event: "handler.org_credential_lookup_failed",
				appId: ctx.appId,
				toolName: ctx.toolId,
				connectionId,
				organizationId,
				status,
				outcome: status >= 500 ? "unavailable" : "denied",
			});
			return {
				token: null,
				status,
				detail: summary,
				...refusedAccountScopes(data),
			};
		}

		const accessToken =
			isRecord(data) && typeof data.accessToken === "string"
				? data.accessToken
				: null;
		const selection = SelectedConnectionCredentialSchema.safeParse(
			isRecord(data) ? data.selectedCredential : undefined,
		);
		if (expectedDefault !== undefined) {
			const expected =
				SelectedConnectionCredentialSchema.safeParse(expectedDefault);
			if (
				!expected.success ||
				!selection.success ||
				expected.data.scope !== "tenant" ||
				selection.data.scope !== "tenant" ||
				expected.data.connectionInstanceId !== undefined ||
				selection.data.connectionInstanceId !== undefined ||
				expected.data.organizationId !== organizationId ||
				selection.data.organizationId !== organizationId ||
				expected.data.providerId !== connectionId ||
				selection.data.providerId !== connectionId ||
				!expected.data.accountRevisionDigest ||
				selection.data.accountRevisionDigest !==
					expected.data.accountRevisionDigest
			)
				return {
					token: null,
					status: 403,
					detail: "The reviewed default account changed",
				};
		}
		if (
			exactAccount &&
			(!selection.success ||
				selection.data.connectionInstanceId !== exactAccount ||
				selection.data.providerId !== connectionId ||
				(resolvedScope !== "hybrid" &&
					selection.data.scope !== resolvedScope) ||
				(selection.data.scope === "user" &&
					selection.data.userId !== callerUserId))
		)
			return {
				token: null,
				status: 403,
				detail: "Could not verify the selected account",
			};
		return {
			token: accessToken,
			...(selection.success && accessToken
				? { selectedCredential: selection.data }
				: {}),
		};
	} catch (error) {
		const timedOut = credentialLookupTimeout(ctx, error);
		const detail = error instanceof Error ? error.message : String(error);
		log.error("Organization connection token lookup threw", {
			event: "handler.org_credential_lookup_exception",
			appId: ctx.appId,
			toolName: ctx.toolId,
			connectionId,
			organizationId,
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
		return timedOut ?? { token: null, detail };
	}
}
