import {
	recordExternalAgentKnowledgeCheckpoint,
	recordExternalAgentKnowledgeDisposition,
} from "@tedix/db/queries/external-agent-identity/knowledge-checkpoints";
import {
	listExternalAgentPrincipals,
	listExternalAgentPrincipalStatuses,
} from "@tedix/db/queries/external-agent-identity/principal-reads";
import { listStaleExternalAgentKnowledgeSessions } from "@tedix/db/queries/external-agent-identity/session-closeout";
import {
	hasExternalAgentWorkAttempt,
	listExternalAgentSessions,
} from "@tedix/db/queries/external-agent-identity/session-reads";
import {
	listExternalAgentVerificationFixtures,
	setExternalAgentVerificationFixtureStatus,
} from "@tedix/db/queries/external-agent-identity/verification-fixtures";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { resolveSessionAuth } from "../resolve-external-agent-session-auth";
import {
	identityOs,
	authOs as authed,
	requireOrganization,
	rethrowIdentityError,
	requireGovernance,
	requireGatewayVerifiedSession,
} from "./external-agent-identity-policy";
import {
	createPrincipal,
	setPrincipalStatus,
	disablePrincipal,
	setWorkManagement,
	renamePrincipal,
} from "./external-agent-principals";
import {
	openOwnerHostSession,
	resolveOwnerHostSession,
	endSession,
	retireAbandonedSession,
} from "./owner-host-sessions";
import {
	recordReview,
	remediateReview,
	getContextualReputation,
	listReputationContexts,
} from "./external-agent-reputation";
import { issueMcpCredential } from "./mcp-credential-issue";
import { revokeMcpCredential } from "./external-agent-mcp-credentials";
import {
	authorizeWorkloadSession,
	resolveFederatedSessionAuth,
	recordVerifiedMcpExecution,
} from "./external-agent-session-auth";

async function requireKnowledgeWorkItem(
	context: BaseContext,
	organizationId: string,
	workItemId: string,
	principalId: string,
	sessionId: string,
): Promise<void> {
	const checkedOut = await hasExternalAgentWorkAttempt(context.db, {
		organizationId,
		workItemId,
		principalId,
		sessionId,
	});
	if (!checkedOut) {
		throw createError(
			ErrorCodes.NOT_FOUND,
			"Knowledge lifecycle Work Item was not checked out by this external Agent-Session",
		);
	}
}

/**
 * A gateway-verified agent session. Verification fixtures are for agents that
 * check the Connected agents controls; people use the owner/admin procedures.
 */
function requireVerifyingAgent(context: BaseContext) {
	if (
		context.authType !== "service-binding" ||
		!context.externalAgentPrincipalId ||
		!context.externalAgentSessionId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Verification fixtures are available only to a verified agent session",
		);
	return {
		principalId: context.externalAgentPrincipalId,
		sessionId: context.externalAgentSessionId,
	};
}

const listVerificationFixtures = authed.listVerificationFixtures.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		const agent = requireVerifyingAgent(context);
		const fixtures = await listExternalAgentVerificationFixtures(context.db, {
			organizationId,
		});
		return fixtures.filter((fixture) => fixture.id !== agent.principalId);
	},
);

const setVerificationFixtureStatus =
	authed.setVerificationFixtureStatus.handler(async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		const agent = requireVerifyingAgent(context);
		try {
			return await setExternalAgentVerificationFixtureStatus(context.db, {
				organizationId,
				principalId: input.principalId,
				actorPrincipalId: agent.principalId,
				actorSessionId: agent.sessionId,
				status: input.status,
				updatedAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	});

const recordKnowledgeCheckpoint = authed.recordKnowledgeCheckpoint.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGatewayVerifiedSession(context, input);
		await requireKnowledgeWorkItem(
			context,
			organizationId,
			input.workItemId,
			input.principalId,
			input.sessionId,
		);
		try {
			return await recordExternalAgentKnowledgeCheckpoint(context.db, {
				organizationId,
				principalId: input.principalId,
				sessionId: input.sessionId,
				checkpoint: {
					idempotencyKey: input.idempotencyKey,
					workItemId: input.workItemId,
					summary: input.summary,
					evidenceRefs: input.evidenceRefs,
					artifactRef: input.artifactRef ?? null,
					recordedAt: new Date().toISOString(),
				},
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);

const recordKnowledgeDisposition = authed.recordKnowledgeDisposition.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGatewayVerifiedSession(context, input);
		await requireKnowledgeWorkItem(
			context,
			organizationId,
			input.workItemId,
			input.principalId,
			input.sessionId,
		);
		const recordedAt = new Date().toISOString();
		try {
			return await recordExternalAgentKnowledgeDisposition(context.db, {
				organizationId,
				principalId: input.principalId,
				sessionId: input.sessionId,
				disposition: {
					type: "no_handoff",
					idempotencyKey: input.idempotencyKey,
					workItemId: input.workItemId,
					reason: input.reason,
					recordedAt,
				},
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);

const listPrincipals = authed.listPrincipals.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGovernance(context);
		return listExternalAgentPrincipals(context.db, {
			organizationId,
			limit: input.limit,
		});
	},
);

const listPrincipalStatusPage = authed.listPrincipalStatusPage.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGovernance(context);
		const rows = await listExternalAgentPrincipalStatuses(context.db, {
			organizationId,
			afterKey: input.afterKey,
			limit: input.limit + 1,
		});
		const items = rows.slice(0, input.limit);
		return {
			items,
			nextAfterKey:
				rows.length > input.limit ? (items.at(-1)?.key ?? null) : null,
		};
	},
);

const listSessions = authed.listSessions.handler(async ({ input, context }) => {
	const organizationId = requireOrganization(context, input.organizationId);
	requireGovernance(context);
	return listExternalAgentSessions(context.db, {
		organizationId,
		principalId: input.principalId,
		limit: input.limit,
	});
});

const listStaleKnowledgeSessions = authed.listStaleKnowledgeSessions.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGovernance(context);
		return listStaleExternalAgentKnowledgeSessions(context.db, {
			organizationId,
			staleBefore: input.staleBefore,
			limit: input.limit,
		});
	},
);

export const externalAgentIdentityContractRouter = identityOs.router({
	createPrincipal,
	setPrincipalStatus,
	listVerificationFixtures,
	setVerificationFixtureStatus,
	disablePrincipal,
	setWorkManagement,
	renamePrincipal,
	openOwnerHostSession,
	resolveOwnerHostSession,
	authorizeWorkloadSession,
	recordKnowledgeCheckpoint,
	recordKnowledgeDisposition,
	endSession,
	retireAbandonedSession,
	resolveSessionAuth,
	resolveFederatedSessionAuth,
	recordVerifiedMcpExecution,
	issueMcpCredential,
	revokeMcpCredential,
	recordReview,
	remediateReview,
	getContextualReputation,
	listReputationContexts,
	listPrincipals,
	listPrincipalStatusPage,
	listSessions,
	listStaleKnowledgeSessions,
});
