import {
	createDescopeMcpServerClient,
	deleteDescopeMcpServerClient,
} from "@tedix/auth/aih-client";
import { aihClientCredentialsTokenUrl } from "@tedix/auth/aih-token";
import { descopeIssuer } from "@tedix/auth/external-identity";
import { DESCOPE_MANAGEMENT_BASE_URL } from "@tedix/auth/types";
import { extractMcpApprovedScopeNames } from "../../services/descope-mcp-server-reconcile";
import { MCP_SCOPE_POLICY } from "@tedix/api-contract/utils/mcp-scope-catalog";
import { loadMcpServerRegistration } from "../../lib/provider-facts-cache";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { markExternalAgentMcpCredentialsReaped } from "@tedix/db/queries/external-agent-identity/mcp-credential-reaping";
import {
	rebindExternalAgentM2mCredential,
	createExternalAgentPrincipal,
} from "@tedix/db/queries/external-agent-identity/principals";
import { ExternalAgentIdentityError } from "@tedix/db/queries/external-agent-identity/errors";
import { getExternalAgentPrincipalByKey } from "@tedix/db/queries/external-agent-identity/principal-reads";
import {
	bindPrincipalIdentity,
	revokePrincipalIdentity,
} from "@tedix/db/queries/principal-identities";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { requireAihEnv } from "./descope-aih-env";
import {
	rethrowIdentityError,
	resolveExternalAgentMcpClientScopes,
} from "./external-agent-identity-policy";
import {
	m2mBinding,
	principalCreatePayload,
} from "./external-agent-principal-payloads";
import { resolveMcpCredentialTarget } from "./mcp-credential-selection";

const M2M_BINDING_TAG = "external-agent-binding";

const CONNECTION_SCOPES = new Set(
	Object.keys(MCP_SCOPE_POLICY.connectionScopes),
);

/**
 * Bind a new principal to its own Descope AIH M2M client instead of an API
 * key. The client is limited to the MCP server the agent will use and to the
 * requested capability scopes, which also become the principal's ceiling. Its
 * client-credentials token authorizes only the session exchange: the gateway
 * never resolves it as a session, so it carries no tool or API authority.
 */
export async function createM2mPrincipal(
	context: BaseContext,
	organizationId: string,
	actor: { type: string; id: string },
	input: {
		key: string;
		displayName: string;
		mcpServerUrl?: string;
		scopes?: string[];
		metadata?: Record<string, unknown>;
	},
) {
	if (!input.mcpServerUrl || !input.scopes?.length)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"An aih_m2m binding requires mcpServerUrl and scopes",
		);
	const aihEnv = requireAihEnv(context.env);
	const { mcpServerId, mcpServerUrl } = await resolveMcpCredentialTarget(
		context,
		organizationId,
		input.mcpServerUrl,
	);
	const mcpServer = await loadMcpServerRegistration(aihEnv, mcpServerId, {
		fresh: true,
	});
	// The approval is spent before this runs, so a refusal here leaves the
	// runner without an identity and asking again. Leave out connection scopes
	// the resource does not register; a session exchange drops them anyway.
	const registered = new Set(
		extractMcpApprovedScopeNames(mcpServer.approvedScopes),
	);
	const scopes = resolveExternalAgentMcpClientScopes(
		input.scopes.filter(
			(scope) => registered.has(scope) || !CONNECTION_SCOPES.has(scope),
		),
		mcpServer.approvedScopes,
	);
	const client = await createDescopeMcpServerClient(aihEnv, {
		forceAddAllAuthorizationInfo: true,
		mcpServerId,
		name: `External agent ${input.displayName} (binding)`,
		scopes,
		tags: [
			M2M_BINDING_TAG,
			`external-agent-org:${organizationId}`,
			`external-agent-principal-key:${input.key}`,
		],
	});
	const issuer = descopeIssuer(
		aihEnv.DESCOPE_PROJECT_ID,
		DESCOPE_MANAGEMENT_BASE_URL,
	);
	const bindingMetadata = {
		allowedScopes: scopes,
		aihClientId: client.clientId,
		aihMcpServerId: mcpServerId,
		aihMcpServerUrl: mcpServerUrl,
	};
	const bindIdentity = (principalId: string) =>
		bindPrincipalIdentity(context.db, {
			organizationId,
			principalType: "external_agent",
			principalId,
			provider: "descope",
			issuer,
			subject: client.clientId,
		});
	try {
		let principal: Awaited<ReturnType<typeof createExternalAgentPrincipal>>;
		let superseded: ReturnType<typeof m2mBinding> = null;
		{
			try {
				principal = await createExternalAgentPrincipal(
					context.db,
					principalCreatePayload(organizationId, actor, input, {
						credentialBindingType: "aih_m2m",
						credentialBindingId: client.id,
						metadata: bindingMetadata,
					}),
				);
			} catch (error) {
				// Re-enrollment: the key already belongs to an active aih_m2m
				// principal on this resource. Its once-only credential went to an
				// earlier run that may be gone, so the approved call rotates the
				// binding to the client just minted and returns its secret once.
				const reenrollable = await reenrollableM2mPrincipal(context.db, {
					organizationId,
					key: input.key,
					mcpServerUrl,
				});
				if (
					!(error instanceof ExternalAgentIdentityError) ||
					error.reason !== "binding_conflict" ||
					!reenrollable
				) {
					if (error instanceof ExternalAgentIdentityError)
						rethrowIdentityError(error);
					throw error;
				}
				const prior = m2mBinding(reenrollable)!;
				const rebound = await rebindExternalAgentM2mCredential(context.db, {
					organizationId,
					principalId: reenrollable.id,
					credentialBindingId: client.id,
					expectedCredentialBindingId: prior.clientRecordId,
					supersededMcpServerId: prior.mcpServerId,
					metadata: {
						...reenrollable.metadata,
						...bindingMetadata,
					},
					updatedAt: new Date().toISOString(),
				});
				if (!rebound) rethrowIdentityError(error);
				principal = rebound;
				superseded = prior;
			}
			await bindIdentity(principal.id);
		}
		if (superseded) {
			const { clientRecordId, mcpServerId } = superseded;
			const cleanupTarget = {
				organizationId,
				principalId: principal.id,
				clientRecordId,
				mcpServerId,
			};
			await revokePrincipalIdentity(context.db, {
				provider: "descope",
				issuer,
				subject: superseded.clientId,
			}).catch((error) => {
				console.warn(
					"Superseded external-agent binding identity revocation failed",
					{
						...cleanupTarget,
						exception: safeExceptionTopology(error),
					},
				);
			});
			try {
				await deleteDescopeMcpServerClient(aihEnv, {
					id: clientRecordId,
					mcpServerId,
				});
				await markExternalAgentMcpCredentialsReaped(context.db, {
					clientRecordIds: [clientRecordId],
					revokedAt: new Date().toISOString(),
				});
			} catch (error) {
				console.warn(
					"Superseded external-agent binding provider cleanup failed",
					{
						...cleanupTarget,
						exception: safeExceptionTopology(error),
					},
				);
			}
		}
		return {
			...principal,
			credential: {
				clientId: client.clientId,
				clientSecret: client.clientSecret,
				tokenUrl: aihClientCredentialsTokenUrl(aihEnv),
				resource: mcpServerUrl,
			},
		};
	} catch (error) {
		await deleteDescopeMcpServerClient(aihEnv, {
			id: client.id,
			mcpServerId,
		}).catch(() => undefined);
		await revokePrincipalIdentity(context.db, {
			provider: "descope",
			issuer,
			subject: client.clientId,
		}).catch(() => undefined);
		rethrowIdentityError(error);
	}
}

/** The existing principal a repeated aih_m2m enrollment may rotate onto. */
async function reenrollableM2mPrincipal(
	db: BaseContext["db"],
	params: { organizationId: string; key: string; mcpServerUrl: string },
) {
	const existing = await getExternalAgentPrincipalByKey(db, {
		organizationId: params.organizationId,
		key: params.key,
	});
	if (
		!existing ||
		existing.status !== "active" ||
		existing.credentialBindingType !== "aih_m2m" ||
		existing.metadata?.aihMcpServerUrl !== params.mcpServerUrl ||
		!m2mBinding(existing)
	)
		return null;
	return existing;
}
