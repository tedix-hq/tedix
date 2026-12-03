import { createDbQueryClient } from "@tedix/db/query-client";
import { hasActiveCapabilityLink } from "@tedix/db/queries/capabilities";
import { getPolicyPackBySlugForOrganization } from "@tedix/db/queries/control-plane/definitions";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempts";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import { z } from "zod";
import { logsDatabase } from "../../../jobs/d1-retention";
import { resolveFleetAuthorityDb } from "../../../lib/fleet-authority";
import { resolveWorkerRevision } from "../../../lib/safe-log-metadata";
import {
	platformCallCostArchiveDigest,
	readPlatformCallCostParitySnapshot,
} from "../../../services/platform-call-cost-parity";
import { createError, ErrorCodes, withAuthorization } from "../../orpc";
import { withOrg } from "../../org-scope";
import { verifiedExternalAgent } from "../work-items-principal";
import { mcpOrAuthOs } from "./policy-resolution";

const policySlug = "platform-call-cost-parity";
const checkerPolicy = z.strictObject({
	organizationId: z.string().min(1),
	checkWorkItemIds: z.array(z.uuid()).min(1).max(20),
});

export const readPlatformCallCostParity = mcpOrAuthOs.readPlatformCallCostParity
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Requires a Connect runner with production_read and an admitted Attempt on a Check named by system policy.",
			},
			"connections.read",
		),
	)
	.use(withOrg)
	.handler(async ({ context, input }) => {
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

		const { db, organizationId, env } = context;
		const agent = await verifiedExternalAgent(context, organizationId);
		if (
			!agent ||
			agent.ownerBound ||
			!(await hasActiveCapabilityLink(db, {
				organizationId,
				slug: "production_read",
				entityKind: agent.executor.type,
				entityId: agent.executor.id,
			}))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"The runner requires the production_read capability",
			);

		// Organization-authored policies cannot grant access to the fleet ledger.
		const revision = await getPolicyPackBySlugForOrganization(
			db,
			organizationId,
			{
				scope: "system",
				slug: policySlug,
			},
		);
		const policy = checkerPolicy.safeParse(revision?.definition[policySlug]);
		if (
			revision?.status !== "active" ||
			revision.organizationId !== null ||
			!policy.success ||
			policy.data.organizationId !== organizationId ||
			!policy.data.checkWorkItemIds.includes(input.workItemId)
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"This Check is not configured for platform call-cost parity",
			);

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

		if (
			input.row?.archiveKey &&
			!platformCallCostArchiveDigest(input.row.archiveKey)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Expected a platform call-cost archive key",
			);

		let snapshot: Awaited<
			ReturnType<typeof readPlatformCallCostParitySnapshot>
		>;
		try {
			const logs = logsDatabase(env);
			snapshot = await readPlatformCallCostParitySnapshot({
				db: resolveFleetAuthorityDb(env),
				logs: logs ? createDbQueryClient(logs) : undefined,
				bucket: env.TEDI_R2_BUCKET,
				input,
			});
		} catch {
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Could not read the platform call-cost snapshot",
			);
		}
		await requireAttempt();
		return {
			...snapshot,
			observedAt: new Date().toISOString(),
			build: resolveWorkerRevision(env),
			policyRevisionId: revision.id,
			workItemId: input.workItemId,
			attemptId: input.attemptId,
		};
	});
