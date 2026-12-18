import {
	getExternalAgentContextualReputation,
	listExternalAgentReputationContexts,
} from "@tedix/db/queries/external-agent-identity/contextual-reputation";
import {
	getExternalAgentPrincipal,
	getExternalAgentPrincipalByCredential,
} from "@tedix/db/queries/external-agent-identity/principal-reads";
import {
	recordExternalAgentReviewEvidence,
	remediateExternalAgentReviewEvidence,
} from "@tedix/db/queries/external-agent-identity/review-evidence";
import { createError, ErrorCodes } from "../orpc";
import {
	authOs as authed,
	requireOrganization,
	rethrowIdentityError,
	requireGovernance,
} from "./external-agent-identity-policy";

export const recordReview = authed.recordReview.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		let reviewer:
			| {
					type: "external_agent";
					id: string;
					sessionId: string;
			  }
			| { type: "user" | "certification_service"; id: string };
		if (context.authType === "apikey" && context.apiKey?.id) {
			const external = await getExternalAgentPrincipalByCredential(context.db, {
				organizationId,
				credentialBindingId: context.apiKey.id,
			});
			if (external) {
				if (!input.reviewerSessionId) {
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"External-agent reviewers must supply their active reviewerSessionId",
					);
				}
				reviewer = {
					type: "external_agent",
					id: external.id,
					sessionId: input.reviewerSessionId,
				};
			} else {
				const actor = requireGovernance(context);
				reviewer = { type: "certification_service", id: actor.id };
			}
		} else if (
			context.authType === "user" &&
			typeof context.user?.sub === "string"
		) {
			requireGovernance(context);
			if (input.reviewerSessionId) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Human reviewers cannot supply an external reviewer session",
				);
			}
			reviewer = { type: "user", id: context.user.sub };
		} else {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"An accountable human, certification service, or external-agent principal is required",
			);
		}
		try {
			return await recordExternalAgentReviewEvidence(context.db, {
				id: crypto.randomUUID(),
				organizationId,
				executionAttributionId: input.executionAttributionId,
				reviewerPrincipalType: reviewer.type,
				reviewerPrincipalId: reviewer.id,
				reviewerSessionId:
					reviewer.type === "external_agent" ? reviewer.sessionId : undefined,
				context: {
					taskFamily: input.taskFamily,
					repositoryKey: input.repositoryKey,
					repositoryVersion: input.repositoryVersion,
					riskLevel: input.riskLevel,
					environment: input.environment,
				},
				outcome: input.outcome,
				score: input.score,
				policyViolationSeverity: input.policyViolationSeverity,
				reviewMethod: input.reviewMethod,
				evidenceRefs: input.evidenceRefs,
				occurredAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);

export const remediateReview = authed.remediateReview.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		const actor = requireGovernance(context);
		try {
			return await remediateExternalAgentReviewEvidence(context.db, {
				organizationId,
				reviewId: input.reviewId,
				evidenceRef: input.evidenceRef,
				resolvedByType: actor.type,
				resolvedById: actor.id,
				resolvedAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);

export const getContextualReputation = authed.getContextualReputation.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGovernance(context);
		const principal = await getExternalAgentPrincipal(context.db, {
			organizationId,
			principalId: input.subjectPrincipalId,
		});
		if (!principal) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"External-agent principal not found",
			);
		}
		return getExternalAgentContextualReputation(context.db, {
			organizationId,
			subjectPrincipalId: principal.id,
			context: {
				taskFamily: input.taskFamily,
				repositoryKey: input.repositoryKey,
				repositoryVersion: input.repositoryVersion,
				riskLevel: input.riskLevel,
				environment: input.environment,
				harness: input.harness,
				harnessVersion: input.harnessVersion,
				modelProvider: input.modelProvider,
				modelId: input.modelId,
				modelVersion: input.modelVersion,
			},
			now: new Date().toISOString(),
			halfLifeDays: input.halfLifeDays,
		});
	},
);

export const listReputationContexts = authed.listReputationContexts.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGovernance(context);
		const principal = await getExternalAgentPrincipal(context.db, {
			organizationId,
			principalId: input.subjectPrincipalId,
		});
		if (!principal) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"External-agent principal not found",
			);
		}
		return listExternalAgentReputationContexts(context.db, {
			organizationId,
			subjectPrincipalId: principal.id,
			limit: input.limit,
		});
	},
);
