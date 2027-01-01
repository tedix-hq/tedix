import { call } from "@orpc/server";
import { ownKeyCodingRoute } from "@tedix/api-contract/utils/runner-providers";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import { createChildWorkItem } from "@tedix/db/queries/work-items/create-child-work-item";
import { verifiedActiveWorkActor } from "../work-items-principal";
import {
	type LaneDispatchPlan,
	isLaneReadyExecutorReference,
} from "@tedix/api-contract/schemas/work-execution";
import { isWorkReminder } from "../../../services/work-reminders";
import {
	defaultAccountableOwner,
	externalAgentWorkCreator,
	workItemCreationActor,
} from "./creation-actor";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects/crud";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import {
	getWorkItemById,
	getWorkItemBySourceIntentId,
	getWorkItemsByIds,
} from "@tedix/db/queries/work-items/work-item-reads";
import {
	assertValidWorkItemProject,
	resolveWorkItemPurpose,
	WorkItemProjectError,
} from "@tedix/db/queries/work-items/purpose";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	prepareFactoryCycle,
	replayFactoryCycle,
} from "../../../services/factory-cycle";
import { requireOrgId } from "../../org-scope";
import { ErrorCodes, createError } from "../../orpc";
import { requireRepeatableTask } from "./repeating-task";
import { workspaceTaskIntentPrefix } from "@tedix/api-contract/utils/workspace-task-intent";
import { requireTaskWorkspace } from "./task-workspace";
import {
	assertActiveWorkItemOwner,
	assertWorkItemAccess,
} from "./access-guards";
import {
	assertOwnerSetLaneExecution,
	ownerHeldRiskLevel,
} from "./owner-lane-policy";
import { keyedRowId } from "../../keyed-create";
import { seededUuid } from "./proposal-start-helpers";
import { authOs } from "./work-authorization";
import {
	rethrowWorkControlError,
	rethrowWorkItemPurposeError,
	rethrowWorkItemWriteError,
} from "./work-item-errors";

function rethrowWorkItemContextError(error: unknown): never {
	if (error instanceof WorkItemProjectError) {
		throw createError(ErrorCodes.NOT_FOUND, "Project not found");
	}
	rethrowWorkItemPurposeError(error);
	rethrowWorkControlError(error);
}

/** Provenance a tedi's open_work_item chat tool stamps; its retries replay. */
const OPEN_WORK_ITEM_SOURCE = "tedi.open_work_item";

export const createProcedure = authOs.create.handler(
	async ({ input: { idempotencyKey, ...request }, context }) => {
		let input = request;
		const orgId = requireOrgId(context);
		const { sourceDocumentTaskKey, workspaceId } = input;
		if (
			sourceDocumentTaskKey &&
			(!input.sourceDocumentId || !workspaceId || idempotencyKey)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"A shared document task key requires a source document and workspace, and replaces the caller's idempotency key",
			);
		let sourceDocumentId: string | undefined;
		const readSourceDocument = async (outputId: string) => {
			const { outputsGet } = await import("../os-output-reads");
			const { output } = await call(outputsGet, { outputId }, { context });
			if (output.kind !== "document")
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"The source must be a document",
				);
			return output.id;
		};
		if (sourceDocumentTaskKey && workspaceId && input.sourceDocumentId) {
			await requireTaskWorkspace(context, orgId, workspaceId);
			sourceDocumentId = await readSourceDocument(input.sourceDocumentId);
		}
		// A keyed create names its row, so a repeated send finds the first one.
		const keyedId = sourceDocumentTaskKey
			? await seededUuid(
					JSON.stringify([
						"document-task",
						orgId,
						workspaceId,
						sourceDocumentId,
						sourceDocumentTaskKey,
					]),
				)
			: idempotencyKey
				? await keyedRowId(context, "work-item", orgId, idempotencyKey)
				: undefined;
		const savedForKey = async () => {
			if (!keyedId || !(await getWorkItemById(context.db, keyedId, orgId)))
				return null;
			return assertWorkItemAccess(context, keyedId);
		};
		const saved = await savedForKey();
		if (saved) return saved;
		if (
			[input.sourceSessionKey, input.sourceIntentId].some((key) =>
				key?.startsWith("workspace:"),
			)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Workspace chat sets its own conversation keys",
			);
		const callerInput = input;
		if (
			input.sourceDocumentId &&
			(input.parentWorkItemId || input.factoryCycle || input.factoryCard)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"A source document can be attached when creating a standalone task",
			);
		if (workspaceId) {
			if (
				input.projectId ||
				input.parentWorkItemId ||
				input.factoryCycle ||
				input.factoryCard ||
				input.sourceIntentId
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Workspace tasks must be standalone",
				);
			if (!sourceDocumentTaskKey)
				await requireTaskWorkspace(context, orgId, workspaceId);
		}
		input = await prepareFactoryCycle(context.db, orgId, input);
		if (input.factoryCard) {
			const { prepareFactoryCard } =
				await import("../../../services/factory-card-envelope");
			input = await prepareFactoryCard(context, orgId, input);
		}
		await assertOwnerSetLaneExecution(
			context,
			orgId,
			callerInput.metadata,
			callerInput,
		);
		if (input.repeats)
			requireRepeatableTask(input.repeats, {
				executorType: input.executorReference?.type,
				dueDate: input.dueDate,
			});
		let attemptedCreate = false;
		try {
			const project = input.projectId
				? await assertValidWorkItemProject(context.db, {
						orgId,
						projectId: input.projectId,
					})
				: null;
			const parent = input.parentWorkItemId
				? await assertWorkItemAccess(context, input.parentWorkItemId)
				: null;
			const purpose = await resolveWorkItemPurpose(context.db, {
				orgId,
				now: new Date().toISOString(),
				objectiveId: input.objectiveId,
				workClass: input.workClass ?? (workspaceId ? "maintenance" : undefined),
				purposeExceptionExpiresAt: input.purposeExceptionExpiresAt,
				parent,
				project,
			});
			const existing = await replayFactoryCycle(context.db, orgId, input);
			if (existing) return existing;
			attemptedCreate = true;
			const executorReference = input.executorReference;
			if (
				parent &&
				(context.externalAgentPrincipalId ||
					context.ownerHostSessionId ||
					context.tediId)
			) {
				const actor = await verifiedActiveWorkActor(context, orgId);
				const child = await createChildWorkItem(context.db, {
					id: keyedId,
					input: { ...input, executorReference },
					parent,
					actor,
					externalSessionKey:
						actor.type === "external_agent"
							? actor.externalSessionKey
							: undefined,
					now: new Date().toISOString(),
				});
				if (child) return child;
			}
			if (input.blockedByWorkItemIds?.length)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Creation-time predecessors require a child of your running Attempt",
				);
			const executor = executorReference?.id;
			const laneExecution = input.metadata?.laneExecution as
				| { delegationDepth?: number; maxAttempts?: number }
				| undefined;
			const factoryCycle = input.metadata?.factoryCycle as
				| { maxAttempts?: number }
				| undefined;
			const metadata = { ...input.metadata };
			delete metadata.executor;
			delete metadata.laneDispatch;
			delete metadata.repeats;
			delete metadata.repeatsSetBy;
			delete metadata.repeatSeries;
			delete metadata.repeatsPaused;
			delete metadata.sourceDocumentTaskKey;
			if (sourceDocumentTaskKey)
				metadata.sourceDocumentTaskKey = sourceDocumentTaskKey;
			if (laneExecution) {
				const {
					delegationDepth: _depth,
					maxAttempts: _attempts,
					...policy
				} = laneExecution;
				metadata.laneExecution = policy;
			}
			if (factoryCycle) {
				const { maxAttempts: _attempts, ...cycle } = factoryCycle;
				metadata.factoryCycle = cycle;
			}
			let modelPin: { executor: string; model: string } | undefined;
			if (input.executorModel) {
				if (!executor || executorReference?.type !== "external_agent")
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"A model needs a local executor to run it; pass the executor too",
					);
				if (input.executorModel.startsWith("key/")) {
					const route = ownKeyCodingRoute(
						await getOrganizationProviders(context.db, orgId),
						input.executorModel,
					);
					if (!route || "problem" in route)
						throw createError(
							ErrorCodes.BAD_REQUEST,
							route?.problem ??
								`${input.executorModel} is not one of the organization's own-key models`,
						);
				}
				modelPin = {
					executor: String(executor),
					model: input.executorModel,
				};
			}
			const laneProject =
				executorReference?.type === "external_agent" &&
				["codex", "claude-code"].includes(String(executor)) &&
				input.projectId
					? await getProjectByIdForOrganization(
							context.db,
							orgId,
							input.projectId,
						)
					: undefined;
			const laneSteward =
				!input.stewardType && !input.stewardId
					? laneProject?.leadTediId
					: undefined;
			const laneDispatch: LaneDispatchPlan | undefined =
				isLaneReadyExecutorReference(executorReference)
					? { state: "ready" as const }
					: undefined;
			if (
				Boolean(input.accountableOwnerType) !==
				Boolean(input.accountableOwnerId)
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"accountableOwnerType and accountableOwnerId must be provided together",
				);
			const createdBy = await workItemCreationActor(context, orgId);
			if (
				!parent &&
				isWorkReminder(input.title) &&
				input.workKind !== "coding" &&
				(context.authType === "tedi" ||
					createdBy?.type === "tedi" ||
					(await externalAgentWorkCreator(context, orgId, createdBy)))
			) {
				const ids = `${input.title}\n${input.description ?? ""}`.match(
					/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi,
				);
				const targets = await getWorkItemsByIds(context.db, {
					orgId,
					ids: [...new Set(ids ?? [])].slice(0, 10),
				});
				if (!targets.length)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"Automated reminders and receipt follow-ups must name an existing Work Item.",
					);
			}
			const owner =
				input.accountableOwnerType || input.accountableOwnerId
					? undefined
					: await defaultAccountableOwner(context, orgId, createdBy);
			const accountableOwnerType = input.accountableOwnerType ?? owner?.type;
			const accountableOwnerId = input.accountableOwnerId || owner?.id;
			if (
				(!accountableOwnerType || !accountableOwnerId) &&
				(await externalAgentWorkCreator(context, orgId, createdBy))
			)
				// Acceptance refuses Work without an accountable owner and only
				// a person can assign one afterwards, so ownerless routine Work
				// an agent files fails here with the one thing it can supply.
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Creating Work as an external agent requires an accountable owner. Pass accountableOwnerType and accountableOwnerId naming the person or tedi that answers for it.",
				);
			await assertActiveWorkItemOwner(
				context.db,
				orgId,
				accountableOwnerType,
				accountableOwnerId,
			);
			await assertActiveWorkItemOwner(
				context.db,
				orgId,
				input.approvalReviewerId ? "user" : undefined,
				input.approvalReviewerId,
			);
			if (!sourceDocumentId && input.sourceDocumentId)
				sourceDocumentId = await readSourceDocument(input.sourceDocumentId);
			const id = keyedId ?? crypto.randomUUID();
			return await createWorkItem(context.db, {
				id,
				orgId,
				// Keep owner/reminder attribution unchanged; record verified agents in the ledger.
				createdBy:
					createdBy ??
					(context.tediId ||
					(context.authType === "service-binding" &&
						context.externalAgentPrincipalId)
						? await verifiedActiveWorkActor(context, orgId)
						: undefined),
				title: input.title,
				description: input.description,
				sourceDocumentId,
				workKind: input.workKind,
				riskLevel: ownerHeldRiskLevel(context.authType, input.riskLevel),
				reviewPolicy: input.reviewPolicy,
				approvalReviewerId: input.approvalReviewerId,
				requiredCapabilities: input.requiredCapabilities,
				requiredAuthorities: input.requiredAuthorities,
				priority: input.priority,
				accountableOwnerType,
				accountableOwnerId,
				stewardType: input.stewardType ?? (laneSteward ? "tedi" : undefined),
				stewardId: input.stewardId ?? laneSteward ?? undefined,
				objectiveId: purpose.objectiveId ?? undefined,
				workClass: purpose.workClass,
				purposeExceptionExpiresAt:
					purpose.purposeExceptionExpiresAt ?? undefined,
				projectId: input.projectId,
				workspaceId,
				parentWorkItemId: input.parentWorkItemId,
				executorType: executorReference?.type,
				executorId: executor === undefined ? undefined : String(executor),
				dispatchState: laneDispatch?.state,
				delegationDepth:
					input.delegationDepth ?? laneExecution?.delegationDepth,
				maxAttempts:
					input.maxAttempts ??
					laneExecution?.maxAttempts ??
					factoryCycle?.maxAttempts,
				rootWorkItemId: input.rootWorkItemId,
				rootGoal: input.rootGoal,
				budgetShareMicros: input.budgetShareMicros,
				sourceSessionKey: input.sourceSessionKey,
				sourceIntentId: workspaceId
					? `${workspaceTaskIntentPrefix(workspaceId)}${id}`
					: input.sourceIntentId,
				dueDate: input.dueDate,
				deadline: input.deadline,
				startAt: input.startAt,
				durationDays: input.durationDays,
				provenance:
					input.provenance === undefined
						? undefined
						: toJsonRecord(input.provenance),
				metadata: toJsonRecord({
					...metadata,
					...(input.repeats
						? {
								repeats: input.repeats,
								repeatsSetBy: createdBy?.type === "user" ? createdBy.id : null,
							}
						: {}),
					// A person who names the tool keeps the task on it.
					...(executor !== undefined &&
					executor !== "any-local" &&
					createdBy?.type === "user"
						? { onlyExecutor: true }
						: {}),
					...(laneDispatch?.score === undefined &&
					!laneDispatch?.reason &&
					!laneDispatch?.note &&
					!modelPin
						? {}
						: {
								laneDispatch: {
									...(modelPin ?? {}),
									...(laneDispatch?.score === undefined
										? {}
										: { score: laneDispatch.score }),
									...(laneDispatch?.reason
										? { reason: laneDispatch.reason }
										: {}),
									...(laneDispatch?.note ? { note: laneDispatch.note } : {}),
								},
							}),
				}),
				createdAt: new Date().toISOString(),
			});
		} catch (error) {
			// The organization/source-intent unique index arbitrates concurrent intake.
			if (attemptedCreate) {
				// The same key arriving twice at once: the second insert loses.
				const first = await savedForKey();
				if (first) return first;
				const winner = await replayFactoryCycle(context.db, orgId, input);
				if (winner) return winner;
				// A tedi's chat retry sends the same key for the same chat: hand back
				// the Work Item the first send made instead of a second one.
				const prior = input.sourceIntentId
					? await getWorkItemBySourceIntentId(context.db, {
							orgId,
							sourceIntentId: input.sourceIntentId,
						})
					: null;
				if (
					prior &&
					prior.provenance?.source === OPEN_WORK_ITEM_SOURCE &&
					input.provenance?.source === OPEN_WORK_ITEM_SOURCE &&
					prior.sourceSessionKey === input.sourceSessionKey
				)
					return prior;
			}
			// Any other caller that reuses a key gets a reason instead of a
			// database failure.
			for (let cause = error; cause instanceof Error; cause = cause.cause)
				if (
					/unique constraint failed: work_items\.org_id, work_items\.source_intent_id|duplicate key value violates unique constraint "uniq_work_items_org_source_intent"/i.test(
						cause.message,
					) ||
					((cause as { code?: unknown }).code === "23505" &&
						(cause as { constraint?: unknown }).constraint ===
							"uniq_work_items_org_source_intent")
				)
					throw createError(
						ErrorCodes.CONFLICT,
						"A Work Item with this sourceIntentId already exists in this organization",
					);
			try {
				rethrowWorkItemWriteError(error);
			} catch (mapped) {
				rethrowWorkItemContextError(mapped);
			}
		}
	},
);
