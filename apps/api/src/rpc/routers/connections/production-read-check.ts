import { hasActiveCapabilityLink } from "@tedix/db/queries/capability-links";
import { getPolicyPackBySlugForOrganization } from "@tedix/db/queries/control-plane/definitions";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import { z } from "zod";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import { verifiedExternalAgent } from "../work-items-external-agent-session";

const checkerPolicy = z.strictObject({
	organizationId: z.string().min(1),
	checkWorkItemIds: z.array(z.uuid()).min(1).max(20),
});

const checkerPolicies = {
	"platform-call-cost-parity": checkerPolicy,
	"organization-log-retention": checkerPolicy,
	"provider-model-rate-receipt": checkerPolicy.extend({
		rateVersionIds: z.array(z.uuid()).min(1).max(100),
	}),
};

export async function authorizeProductionReadCheck(
	context: BaseContext & { organizationId: string },
	input: { workItemId: string; attemptId: string },
	policySlug: keyof typeof checkerPolicies,
	refusal: string,
) {
	if (
		context.authType !== "service-binding" ||
		context.serviceBindingPrincipal !== "mcp-edge" ||
		context.serviceBindingAuthorization?.source !== "mcp-tool" ||
		!hasScope(context.tediScopes ?? [], "connections.read")
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"An authenticated Connect tool call is required",
		);

	const { db, organizationId } = context;
	const agent = await verifiedExternalAgent(context, organizationId);
	if (
		!agent ||
		agent.ownerBound ||
		!(await hasActiveCapabilityLink(db, {
			organizationId,
			slug: "production-read",
			entityKind: agent.executor.type,
			entityId: agent.executor.id,
		}))
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The runner requires the production-read capability",
		);

	const revision = await getPolicyPackBySlugForOrganization(
		db,
		organizationId,
		{
			scope: "system",
			slug: policySlug,
		},
	);
	const schema: z.ZodType<
		z.output<typeof checkerPolicy> & { rateVersionIds?: string[] }
	> = checkerPolicies[policySlug];
	const policy = schema.safeParse(revision?.definition[policySlug]);
	if (
		revision?.status !== "active" ||
		revision.organizationId !== null ||
		!policy.success ||
		policy.data.organizationId !== organizationId ||
		!policy.data.checkWorkItemIds.includes(input.workItemId)
	)
		throw createError(ErrorCodes.FORBIDDEN, refusal);

	const requireAttempt = async () => {
		const forbidden = createError(
			ErrorCodes.FORBIDDEN,
			"This Check requires the runner's active admitted Attempt",
		);
		try {
			const attempt = await getAuthoritativeWorkItemAttempt(db, {
				orgId: organizationId,
				workItemId: input.workItemId,
				attemptId: input.attemptId,
				executor: agent.executor,
				sessionId: agent.executor.sessionId,
				externalSessionKey: agent.externalSessionKey,
			});
			if (!attempt.admissionId) throw forbidden;
		} catch (error) {
			if (error instanceof WorkFactoryError && error.code === "STALE_ATTEMPT")
				throw forbidden;
			throw error;
		}
	};
	await requireAttempt();
	return { policyRevisionId: revision.id, policy: policy.data, requireAttempt };
}
