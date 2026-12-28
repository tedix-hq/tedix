/**
 * Triage: a proposed Work Item is in triage, with or without a project. Accept
 * is the first exit (`acceptProcedure`); these are the other three, plus the
 * queues that show what still needs a decision.
 */
import {
	countTriageQueues,
	declineProposedWorkItem,
	listTriageQueue,
	markWorkItemDuplicate,
	snoozeProposedWorkItem,
} from "@tedix/db/queries/work-items/triage";
import { asksForNoCodeChange } from "../../../services/work-no-code-outcome";
import { listProjects } from "@tedix/db/queries/projects/crud";
import { acceptWorkItem } from "@tedix/db/queries/work-items/work-item-accept";
import { excludedAgentReviewProjectId } from "../../../services/agent-review-access";
import { requireFactoryAcceptance } from "../../../services/factory-cycle";
import { withOrg } from "../../org-scope";
import { createError, ErrorCodes } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { assertWorkItemAccess } from "./access-guards";
import { authOs } from "./work-authorization";
import { rethrowWorkItemWriteError } from "./work-item-errors";
import { workItemStewardActor } from "./steward-policy";
import {
	requireProposalTriageOwner,
	workTriageAuthority,
	workTriageGrant,
} from "./triage-policy";
import {
	readProposalVerdictState,
	reverseProposalVerdict,
} from "@tedix/db/queries/work-items/proposal-triage";

export const getProposalVerdictProcedure = authOs.getProposalVerdict
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The proposal verdict is read only for a Work Item in the verified organization",
			},
			"mcp:work.read",
		),
	)
	.handler(async ({ input, context }) =>
		readProposalVerdictState(
			context.db,
			await assertWorkItemAccess(context, input.id),
		),
	);

export const reverseProposalVerdictProcedure = authOs.reverseProposalVerdict
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only a verified human organization owner may reverse an automatic proposal verdict",
			},
			"mcp:work.write",
		),
	)
	.handler(async ({ input, context }) => {
		const item = await assertWorkItemAccess(context, input.id);
		const actor = await requireProposalTriageOwner(context, item.orgId);
		try {
			return await reverseProposalVerdict(context.db, item, {
				actor,
				expectedVersion: input.expectedWorkItemVersion,
				reason: input.reason,
				now: new Date().toISOString(),
			});
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	});

const triageWriteOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Each triage exit enforces organization scope plus the owner, admin or granted steward policy for the Work Item",
		},
		"mcp:messaging.write",
	),
);

const triageReadOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"The triage queues are scoped to the verified organization",
		},
		"mcp:work.read",
	),
);

export const acceptTriageProcedure = triageWriteOs.acceptTriage.handler(
	async ({ input, context }) => {
		const item = await assertWorkItemAccess(context, input.id);
		const triage = item.projectId
			? await workTriageAuthority(context, item, item.projectId, {
					projectOwnerCustody: true,
				})
			: undefined;
		if (!triage)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the project lead tedi can accept routine proposals under the project Work triage grant (workTriage). An organization owner can enable it in the project’s Automatic triage settings with “Allow lead to triage.”",
			);
		if (
			!item.accountableOwnerId ||
			item.executorType !== "external_agent" ||
			!triage.grant.executors.some((id) => id === item.executorId)
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"The project Work triage grant is active. Route the proposal with update_work_item_specification using an executor listed for this project by list_work_triage, then retry acceptance with the updated Work Item version. If an executor is already assigned, the grant must permit that executor.",
			);
		const acceptanceContract = {
			version: 1 as const,
			doneLooksLike: input.doneLooksLike,
		};
		try {
			requireFactoryAcceptance(item.metadata, acceptanceContract);
			return await acceptWorkItem(context.db, {
				noCodeOutcome: await asksForNoCodeChange(
					context.env,
					context.db,
					item,
					input.doneLooksLike,
				),
				orgId: item.orgId,
				workItemId: item.id,
				actor: triage.actor,
				expectedWorkItemVersion: input.expectedWorkItemVersion,
				acceptanceContract,
			});
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

export const declineProcedure = triageWriteOs.decline.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const actor = await workItemStewardActor(
			context,
			workItem,
			"cancellation",
			input.reason,
			{ allowCreatorWithdrawal: true },
		);
		try {
			return await declineProposedWorkItem(context.db, {
				creatorWithdrawal:
					"creatorWithdrawal" in actor && actor.creatorWithdrawal === true,
				orgId: workItem.orgId,
				workItemId: workItem.id,
				actor,
				reason: input.reason,
				expectedWorkItemVersion: workItem.version,
			});
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

export const markDuplicateProcedure = triageWriteOs.markDuplicate.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const original = await assertWorkItemAccess(
			context,
			input.duplicateOfWorkItemId,
		);
		if (original.id === workItem.id)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"A Work Item cannot duplicate itself",
			);
		const reason = input.reason ?? `Duplicate of "${original.title}"`;
		const duplicateProjectId = workItem.projectId ?? original.projectId;
		const originalInScope =
			original.projectId === duplicateProjectId ||
			(original.accountableOwnerType === "tedi" &&
				original.accountableOwnerId === context.tediId);
		const triage =
			input.reason?.trim() &&
			original.projectId &&
			duplicateProjectId &&
			originalInScope &&
			(original.disposition === "accepted" ||
				original.disposition === "completed")
				? await workTriageAuthority(context, workItem, duplicateProjectId)
				: undefined;
		const actor =
			triage?.actor ??
			(await workItemStewardActor(context, workItem, "cancellation", reason));
		try {
			return await markWorkItemDuplicate(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				actor,
				relationId: crypto.randomUUID(),
				duplicateOfWorkItemId: original.id,
				reason,
				expectedWorkItemVersion: workItem.version,
			});
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

export const snoozeProcedure = triageWriteOs.snooze.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const actor = await workItemStewardActor(
			context,
			workItem,
			"specification",
		);
		const now = new Date().toISOString();
		if (input.until !== null && Date.parse(input.until) <= Date.parse(now))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"A snooze must end at a future time",
			);
		try {
			return await snoozeProposedWorkItem(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				actor,
				until: input.until,
				expectedWorkItemVersion: workItem.version,
				at: now,
			});
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

export const listTriageProcedure = triageReadOs.listTriage
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const limit = input?.limit ?? 50;
		const offset = input?.offset ?? 0;
		const now = new Date().toISOString();
		const tediId = context.tediId;
		const excludeProjectId = await excludedAgentReviewProjectId(context, orgId);
		const scope = { orgId, now, excludeProjectId };
		const projectId = input?.projectId ?? null;
		const [data, counts, ledProjects] = await Promise.all([
			listTriageQueue(context.db, {
				...scope,
				projectId,
				limit,
				offset,
			}),
			countTriageQueues(context.db, scope),
			tediId
				? listProjects(context.db, {
						orgId,
						excludeProjectId,
						leadTediId: tediId,
						status: "active",
						limit: 100,
					})
				: undefined,
		]);
		const total =
			counts.queues.find((queue) => queue.projectId === projectId)?.count ?? 0;
		return {
			data,
			pagination: {
				limit,
				offset,
				total,
				hasMore: offset + data.length < total,
			},
			queues: counts.queues,
			snoozed: counts.snoozed,
			...(tediId && ledProjects
				? {
						routingProjects: ledProjects.data.flatMap((project) => {
							const grant = workTriageGrant(project, tediId);
							return grant
								? [
										{
											id: project.id,
											name: project.name,
											executors: grant.executors,
										},
									]
								: [];
						}),
					}
				: {}),
		};
	});
