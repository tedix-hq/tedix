/**
 * Sensitive-data lock on a run, for people and the agents acting for them.
 *
 * The lock is set by the MCP gateway (`mcpGovernance.latchRunSensitiveData`)
 * when a run reads a sensitive source. Anyone who may read tedis can see it;
 * only a signed-in human owner or admin may clear it, and the clear is audited.
 */

import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import {
	clearRunSensitiveDataLatch,
	getRunSensitiveDataLatch,
} from "@tedix/db/queries/sensitive-data-latch";
import { AUTHZ } from "../../orpc-authorization";
import { createError, ErrorCodes } from "../../orpc";
import { withOrg } from "../../org-scope";
import { authedSkills } from "../cognitive-shared";
import { verifiedActiveUserMembership } from "../work-items-user-membership";

export const SENSITIVE_DATA_LATCH_CLEARED_ACTION =
	"run.sensitive_data_latch_cleared";

export const skillsGetRunSensitiveDataLatch =
	authedSkills.getRunSensitiveDataLatch
		.use(AUTHZ.tedisRead)
		.use(withOrg)
		.handler(async ({ input, context }) => {
			const organizationId = context.organizationId;
			const { known, latch } = await getRunSensitiveDataLatch(context.db, {
				organizationId,
				runRef: input.runRef,
			});
			return { known, latch };
		});

export const skillsClearRunSensitiveDataLatch =
	authedSkills.clearRunSensitiveDataLatch
		.use(AUTHZ.tedisWrite)
		.use(withOrg)
		.handler(async ({ input, context }) => {
			if (
				context.ownerHostSessionId ||
				context.externalAgentPrincipalId ||
				context.tediId ||
				context.browserAgentSeat
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"An agent session cannot clear a run's sensitive-data lock",
				);
			const organizationId = context.organizationId;
			const membership = await verifiedActiveUserMembership(
				context,
				organizationId,
				"owner or admin",
			);
			if (membership.role !== "owner" && membership.role !== "admin")
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only an owner or admin can clear a run's sensitive-data lock",
				);
			const db = context.db;
			const state = await getRunSensitiveDataLatch(db, {
				organizationId,
				runRef: input.runRef,
			});
			if (!state.known)
				throw createError(ErrorCodes.NOT_FOUND, "Run not found");
			const latch = await clearRunSensitiveDataLatch(db, {
				organizationId,
				runRef: input.runRef,
			});
			if (!latch) return { cleared: false, latch: null };
			await insertAuditEvent(context.db, {
				organizationId,
				actorId: membership.userId,
				actorType: "user",
				action: SENSITIVE_DATA_LATCH_CLEARED_ACTION,
				resourceType: input.runRef.kind,
				resourceId: input.runRef.id,
				metadata: {
					reason: input.reason,
					reviewerRole: membership.role,
					latch,
				},
			});
			return { cleared: true, latch };
		});
