import {
	getWorkItemById,
	getWorkItemBySourceIntentId,
} from "@tedix/db/queries/work-items/work-item-reads";
import { requireOrgId } from "../rpc/org-scope";
import { call } from "@orpc/server";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import type { DecisionEnvelope } from "@tedix/api-contract/schemas/os-decision-deck";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { recordDecisionCardDelegation } from "./decision-card-delegation";

type Effect = NonNullable<DecisionEnvelope["options"][number]["effect"]>;

export async function dispatchDecisionCardEffect(
	context: BaseContext,
	effect: Effect,
	requestId: string,
	proposal: string,
	ownerId: string,
	scope?: string,
) {
	switch (effect.kind) {
		case "create_owner_task": {
			const orgId = requireOrgId(context);
			const source = await getWorkItemById(
				context.db,
				effect.workItemId,
				orgId,
			);
			if (!source)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"The source task is unavailable",
				);
			const sourceIntentId = `decision-owner-task:${requestId}`;
			const lookup = () =>
				getWorkItemBySourceIntentId(context.db, { orgId, sourceIntentId });
			let task: WorkItem | null = await lookup();
			if (!task) {
				const { createProcedure } =
					await import("../rpc/routers/work-items/work-item-create");
				try {
					task = await call(
						createProcedure,
						{
							title: effect.title,
							description: effect.description,
							workKind: "communication",
							riskLevel: "low",
							parentWorkItemId: source.id,
							projectId: source.projectId ?? undefined,
							accountableOwnerType: "user",
							accountableOwnerId: ownerId,
							sourceIntentId,
							metadata: {
								source: "decision-owner-task",
								requestId,
								sendingReservedForOwner: true,
							},
						},
						{ context },
					);
				} catch (error) {
					task = await lookup();
					if (!task) throw error;
				}
			}
			return { kind: effect.kind, targetId: task.id, state: task.disposition };
		}
		case "accept_work": {
			const { acceptProcedure } =
				await import("../rpc/routers/work-items/work-item-accept");
			const row = await call(
				acceptProcedure,
				{
					id: effect.workItemId,
					acceptanceContract: {
						version: 1,
						doneLooksLike: effect.doneLooksLike,
					},
				},
				{ context },
			);
			return { kind: effect.kind, targetId: row.id, state: row.disposition };
		}
		case "complete_work": {
			const { completeProcedure } =
				await import("../rpc/routers/work-items/work-item-complete");
			const row = await call(
				completeProcedure,
				{ id: effect.workItemId },
				{ context },
			);
			return { kind: effect.kind, targetId: row.id, state: row.disposition };
		}
		case "record_adr": {
			const { addCommentProcedure } =
				await import("../rpc/routers/work-items/lifecycle-marketing");
			const row = await call(
				addCommentProcedure,
				{
					id: effect.workItemId,
					body: `Architecture decision approved: ${proposal}\nCommit: ${effect.commitSha}`,
					metadata: {
						schema: "tedix.adr-decision.v1",
						requestId,
						commitSha: effect.commitSha,
						decision: "approved",
					},
				},
				{ context },
			);
			return {
				kind: effect.kind,
				targetId: effect.workItemId,
				receiptId: row.id,
				state: "approved",
			};
		}
		case "record_review": {
			const { osWorkspacesContractRouter } =
				await import("../rpc/routers/os-workspaces");
			const output = await call(
				osWorkspacesContractRouter.outputs.get,
				{ outputId: effect.outputId },
				{ context },
			);
			if (output.currentRevision.id !== effect.revisionId)
				throw createError(
					ErrorCodes.CONFLICT,
					"This document changed; review its current revision",
				);
			const { addCommentProcedure } =
				await import("../rpc/routers/work-items/lifecycle-marketing");
			const row = await call(
				addCommentProcedure,
				{
					id: effect.workItemId,
					body: `Review approved: ${proposal}\nOutput: ${effect.outputId}; revision: ${effect.revisionId}.`,
					metadata: {
						schema: "tedix.document-review.v1",
						requestId,
						outputId: effect.outputId,
						revisionId: effect.revisionId,
						decision: "approved",
					},
				},
				{ context },
			);
			return {
				kind: effect.kind,
				targetId: effect.workItemId,
				receiptId: row.id,
				state: "approved",
			};
		}
		case "file_request": {
			const { workAgentSessionsContractRouter } =
				await import("../rpc/routers/work-agent-sessions");
			const result = await call(
				workAgentSessionsContractRouter.fileRequest,
				{
					id: effect.requestId,
					projectId: effect.projectId,
					expectedProjectId: effect.expectedProjectId,
				},
				{ context },
			);
			return {
				kind: effect.kind,
				targetId: result.request.id,
				projectId: result.request.projectId ?? null,
				state: "filed",
			};
		}
		case "delegate_work":
			return recordDecisionCardDelegation(
				context,
				effect,
				requestId,
				ownerId,
				scope ?? proposal,
			);
		case "restart_work":
		case "cancel_work":
		case "own_work": {
			const orgId = requireOrgId(context);
			const card = await getWorkInteraction(context.db, {
				orgId,
				interactionId: requestId,
			});
			const work = await getWorkItemById(context.db, effect.workItemId, orgId);
			if (!work || card?.workItemId !== work.id)
				throw createError(ErrorCodes.NOT_FOUND, "The task is unavailable");
			if (
				work.disposition !== "accepted" ||
				work.version !== effect.workVersion
			)
				throw createError(
					ErrorCodes.CONFLICT,
					"The task changed since this card was made; open the task to see where it stands",
				);
			// Each procedure applies the task's own owner, admin and steward rules.
			if (effect.kind === "cancel_work") {
				const { cancelFactoryWorkItemProcedure } =
					await import("../rpc/routers/work-items/work-item-review");
				const row = await call(
					cancelFactoryWorkItemProcedure,
					{
						id: work.id,
						reason: `Closed from the card “${proposal}”.`.slice(0, 2000),
					},
					{ context },
				);
				return { kind: effect.kind, targetId: work.id, state: row.disposition };
			}
			const { updateSpecificationProcedure } =
				await import("../rpc/routers/work-items/work-item-update-specification");
			await call(
				updateSpecificationProcedure,
				{
					id: work.id,
					expectedWorkItemVersion: work.version,
					...(effect.kind === "own_work"
						? {
								accountableOwnerType: "user" as const,
								accountableOwnerId: ownerId,
							}
						: {
								// A changed agent queues the task for it; the same
								// agent only needs the runner's hold lifted.
								...(effect.executor === work.executorId
									? {}
									: {
											executorReference: {
												type: "external_agent" as const,
												id: effect.executor,
											},
										}),
								laneDispatch: { state: "ready" as const },
							}),
				},
				{ context },
			);
			return {
				kind: effect.kind,
				targetId: work.id,
				state: effect.kind === "own_work" ? "owned" : "queued",
			};
		}
		case "settle_waiting_check": {
			const orgId = requireOrgId(context);
			const card = await getWorkInteraction(context.db, {
				orgId,
				interactionId: requestId,
			});
			if (card?.workItemId !== effect.workItemId)
				throw createError(ErrorCodes.NOT_FOUND, "The Check is unavailable");
			const { verifiedActiveWorkActor } =
				await import("../rpc/routers/work-items-principal");
			const { rethrowWorkItemWriteError } =
				await import("../rpc/routers/work-items/work-item-errors");
			const { settleWaitingCheck } =
				await import("@tedix/db/queries/work-items/hand-in");
			const actor = await verifiedActiveWorkActor(context, orgId);
			if (actor.type !== "user")
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only the Work's accountable person can decide",
				);
			try {
				const work = await settleWaitingCheck(context.db, {
					orgId,
					checkId: effect.workItemId,
					actorId: actor.id,
					action: effect.action,
					at: new Date().toISOString(),
				});
				return {
					kind: effect.kind,
					targetId: work.id,
					state: effect.action === "accept" ? work.disposition : "sent_back",
				};
			} catch (error) {
				return rethrowWorkItemWriteError(error);
			}
		}
		case "publish_docs": {
			const { docsContractRouter } = await import("../rpc/routers/docs");
			const published = await call(
				docsContractRouter.publishBuild,
				{ siteId: effect.siteId, buildId: effect.buildId },
				{ context },
			);
			return {
				kind: effect.kind,
				targetId: effect.siteId,
				receiptId: published.release.id,
				state: "published",
			};
		}
		case "raise_budget_limit": {
			const { getWorkBudgetEnvelopeById } =
				await import("@tedix/db/queries/work-items/budgets");
			const envelope = await getWorkBudgetEnvelopeById(context.db, {
				orgId: requireOrgId(context),
				envelopeId: effect.envelopeId,
			});
			if (!envelope?.enabled)
				throw createError(ErrorCodes.NOT_FOUND, "This budget was removed");
			if (envelope.limitMicros !== effect.expectedLimitMicros)
				throw createError(
					ErrorCodes.CONFLICT,
					"This budget's limit already changed; check it under Work › Capacity",
				);
			// The budget API's own owner/admin check applies.
			const { putBudgetEnvelopeProcedure } =
				await import("../rpc/routers/work-items/work-resource-pools");
			const raised = await call(
				putBudgetEnvelopeProcedure,
				{
					scopeType: envelope.scopeType,
					scopeId: envelope.scopeId,
					limitMicros: effect.limitMicros,
					reservationMicros: envelope.reservationMicros,
					expectedVersion: envelope.version,
				},
				{ context },
			);
			return {
				kind: effect.kind,
				targetId: raised.id,
				state: "raised",
			};
		}
		case "publish_support": {
			const { supportContractRouter } = await import("../rpc/routers/support");
			const { supportReplyPublishVersion } =
				await import("./support-draft-decision");
			const card = await getWorkInteraction(context.db, {
				orgId: requireOrgId(context),
				interactionId: requestId,
			});
			const receipt = await call(
				supportContractRouter.publish,
				{
					ticketId: effect.ticketId,
					expectedVersion: card
						? await supportReplyPublishVersion(context, card, effect)
						: effect.expectedVersion,
					idempotencyKey: `decision:${requestId}`,
				},
				{ context },
			);
			return {
				kind: effect.kind,
				targetId: effect.ticketId,
				state: receipt.status,
			};
		}
	}
}
