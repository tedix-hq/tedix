import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { listPendingDelegationRuns } from "@tedix/db/queries/kernel-run-reads";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { createError, ErrorCodes } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { resolveOrganizationId } from "../kernel/runtime-shared";
import { deriveApprovalAuthority } from "../kernel/context-app-capabilities";
import { authed } from "./policy-normalization";
import { reviewDelegationAutonomy } from "./delegation-autonomy-review";
import { respondKernelDelegationRecommendationApprovalCore } from "./delegation-recommendation-approval";
import { releaseWorkstationDelegationAutonomy } from "./delegation-autonomy-workstation";
import { closePolicyBlockedDelegation } from "./delegation-autonomy-blocked";

export const sweepDelegationAutonomyRoute = authed.sweepDelegationAutonomy
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Policy sweeps require a freshly verified active owner/admin in the selected organization",
			},
			"mcp:tedis.write",
		),
	)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const userId = context.descopeUserId ?? context.user?.sub;
		const member = userId
			? await getMemberByUserId(context.db, organizationId, userId)
			: null;
		if (
			!member ||
			member.status !== "active" ||
			!deriveApprovalAuthority(member.role)
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"An active owner/admin must request the policy sweep",
			);
		const runs = await listPendingDelegationRuns(context.db, {
			organizationId,
			limit: input.limit + 1,
			cursor: input.cursor,
		});
		const dispatched: string[] = [];
		const blocked: Array<{ runId: string; reason: string }> = [];
		const held: Array<{ runId: string; reason: string }> = [];
		const page = runs.slice(0, input.limit);
		const sweepId = crypto.randomUUID();
		const recordAudit = (phase: "started" | "completed") =>
			insertAuditEvent(context.db, {
				organizationId,
				actorType: "user",
				actorId: userId!,
				action: "kernel.delegation.autonomy_swept",
				resourceType: "organization",
				resourceId: organizationId,
				metadata: {
					sweepId,
					phase,
					policyVersion: 1,
					excludeReferences: input.excludeReferences,
					candidateRunIds: page.map((run) => run.id),
					dispatched: [...dispatched],
					blocked: [...blocked],
					held: [...held],
				},
				ipAddress: context.headers.get("CF-Connecting-IP"),
				userAgent: context.headers.get("User-Agent"),
			});
		await recordAudit("started");
		for (const run of page) {
			if (
				input.excludeReferences.some((reference) =>
					JSON.stringify(run).includes(reference),
				)
			) {
				held.push({ runId: run.id, reason: "operator-excluded reference" });
				continue;
			}
			try {
				const review = await reviewDelegationAutonomy(context, run);
				if (!review.allowed) {
					if (review.executionBlocked) {
						if (await closePolicyBlockedDelegation(context, run))
							blocked.push({ runId: run.id, reason: review.reason });
						else
							held.push({
								runId: run.id,
								reason: "delegation or policy changed; reload",
							});
					} else held.push({ runId: run.id, reason: review.reason });
					continue;
				}
				if (review.workstation)
					await releaseWorkstationDelegationAutonomy(context, {
						organizationId,
						runId: run.id,
					});
				else
					await respondKernelDelegationRecommendationApprovalCore(context, {
						organizationId,
						run,
						decision: "approve",
						resolvedBy: {
							type: "policy",
							id: review.policyPack
								? `${review.policyPack.id}@${review.policyPack.version}`
								: "delegation-autonomy.v1",
						},
						note: "Released by the organization's active autonomy policy; no human approval was supplied.",
					});
				dispatched.push(run.id);
			} catch (error) {
				held.push({
					runId: run.id,
					reason:
						error instanceof Error ? error.message : "policy release failed",
				});
			}
		}
		const last = page.at(-1);
		await recordAudit("completed");
		return {
			sweepId,
			dispatched,
			blocked,
			held,
			nextCursor:
				runs.length > input.limit && last
					? { at: last.createdAt, id: last.id }
					: null,
		};
	});
