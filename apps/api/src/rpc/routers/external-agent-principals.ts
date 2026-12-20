import {
	deleteDescopeMcpServerClient,
	deleteDescopeMcpServerClients,
} from "@tedix/auth/aih-client";
import { isLocalExternalAgentCredential } from "@tedix/auth/external-agent-credential";
import { descopeIssuer } from "@tedix/auth/external-identity";
import { DESCOPE_MANAGEMENT_BASE_URL } from "@tedix/auth/types";
import { markExternalAgentMcpCredentialsReaped } from "@tedix/db/queries/external-agent-identity/mcp-credential-reaping";
import {
	finishExternalAgentProviderCleanup,
	listPendingExternalAgentProviderCleanup,
} from "@tedix/db/queries/external-agent-identity/mcp-credential-provider-cleanup";
import { getExternalAgentPrincipal } from "@tedix/db/queries/external-agent-identity/principal-reads";
import {
	createExternalAgentPrincipal,
	disableExternalAgentPrincipal,
	renameExternalAgentPrincipal,
	setExternalAgentPrincipalStatus,
	setExternalAgentWorkManagement,
} from "@tedix/db/queries/external-agent-identity/principals";
import { revokePrincipalIdentity } from "@tedix/db/queries/principal-identities";
import { createError, ErrorCodes } from "../orpc";
import { requireAihEnv } from "./descope-aih-env";
import {
	authOs as authed,
	requireGovernance,
	requireHumanUser,
	requireOrganization,
	rethrowIdentityError,
	workloadAllowedScopes,
} from "./external-agent-identity-policy";
import { createM2mPrincipal } from "./external-agent-principal-enrollment";
import {
	m2mBinding,
	principalCreatePayload,
} from "./external-agent-principal-payloads";
import { OWNER_HOST_PRINCIPAL_KEY_PREFIX } from "./owner-host-principal";
import { verifiedActiveUserMembership } from "./work-items-user-membership";

export const createPrincipal = authed.createPrincipal.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		const actor = requireGovernance(context);
		if (input.key.toLowerCase().startsWith(OWNER_HOST_PRINCIPAL_KEY_PREFIX)) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Principal keys starting with "${OWNER_HOST_PRINCIPAL_KEY_PREFIX}" are reserved for owner-host sessions`,
			);
		}
		if (input.credentialBindingType === "aih_m2m")
			return createM2mPrincipal(context, organizationId, actor, input);
		const credentialBindingId = input.credentialBindingId ?? "";
		if (
			!credentialBindingId.startsWith("repo:") ||
			workloadAllowedScopes(input.metadata).length === 0
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"GitHub Actions workload bindings require an exact repo subject and non-empty metadata.allowedScopes",
			);
		}
		try {
			return await createExternalAgentPrincipal(
				context.db,
				principalCreatePayload(organizationId, actor, input, {
					credentialBindingType: input.credentialBindingType,
					credentialBindingId,
				}),
			);
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);

export const setPrincipalStatus = authed.setPrincipalStatus.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGovernance(context);
		try {
			return await setExternalAgentPrincipalStatus(context.db, {
				organizationId,
				principalId: input.principalId,
				status: input.status,
				updatedAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);

export const disablePrincipal = authed.disablePrincipal.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGovernance(context);
		try {
			const params = { organizationId, principalId: input.principalId };
			const principal = await getExternalAgentPrincipal(context.db, params);
			await disableExternalAgentPrincipal(context.db, {
				...params,
				reason: input.reason,
				now: new Date().toISOString(),
			});
			// An M2M-bound principal's exchange client must stop minting bearers
			// the moment the principal is retired.
			const binding = principal ? m2mBinding(principal) : null;
			let bindingCleanupFailed = false;
			if (binding) {
				const aihEnv = requireAihEnv(context.env);
				await deleteDescopeMcpServerClient(aihEnv, {
					id: binding.clientRecordId,
					mcpServerId: binding.mcpServerId,
				}).catch(() => {
					bindingCleanupFailed = true;
				});
				await revokePrincipalIdentity(context.db, {
					provider: "descope",
					issuer: descopeIssuer(
						aihEnv.DESCOPE_PROJECT_ID,
						DESCOPE_MANAGEMENT_BASE_URL,
					),
					subject: binding.clientId,
				}).catch(() => undefined);
			}
			const pending = await listPendingExternalAgentProviderCleanup(
				context.db,
				params,
			);
			const groups = new Map<string, string[]>();
			for (const row of pending) {
				const ids = groups.get(row.mcpServerId) ?? [];
				ids.push(row.clientRecordId);
				groups.set(row.mcpServerId, ids);
			}
			let failed = bindingCleanupFailed;
			for (const [mcpServerId, ids] of groups) {
				for (let i = 0; i < ids.length; i += 100) {
					const chunk = ids.slice(i, i + 100);
					try {
						const remoteIds = chunk.filter(
							(id) => !isLocalExternalAgentCredential(id),
						);
						if (remoteIds.length)
							await deleteDescopeMcpServerClients(requireAihEnv(context.env), {
								mcpServerId,
								ids: remoteIds,
							});
						await markExternalAgentMcpCredentialsReaped(context.db, {
							clientRecordIds: chunk,
							revokedAt: new Date().toISOString(),
						});
					} catch {
						failed = true;
					}
				}
			}
			return await finishExternalAgentProviderCleanup(context.db, {
				...params,
				failed,
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);

export const setWorkManagement = authed.setWorkManagement.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireHumanUser(context);
		const membership = await verifiedActiveUserMembership(
			context,
			organizationId,
			"owner/admin",
		);
		if (membership.role !== "owner" && membership.role !== "admin")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Work management grants require an active organization owner or admin",
			);
		if (
			input.grant &&
			"scope" in input.grant &&
			input.grant.scope === "project"
		) {
			const { getProjectByIdForOrganization } =
				await import("@tedix/db/queries/projects/crud");
			if (
				!(await getProjectByIdForOrganization(
					context.db,
					organizationId,
					input.grant.projectId,
				))
			)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Project not found in this organization",
				);
		}
		try {
			return await setExternalAgentWorkManagement(context.db, {
				organizationId,
				principalId: input.principalId,
				grant: input.grant,
				actorId: membership.userId,
				updatedAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);

export const renamePrincipal = authed.renamePrincipal.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGovernance(context);
		try {
			return await renameExternalAgentPrincipal(context.db, {
				organizationId,
				principalId: input.principalId,
				displayName: input.displayName,
				updatedAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);
