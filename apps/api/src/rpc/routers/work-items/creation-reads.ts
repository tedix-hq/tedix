import { sumWorkItemRunCosts } from "@tedix/db/queries/work-items/work-cost-queries";
import { ownKeyCodingRoute } from "@tedix/api-contract/utils/runner-providers";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import { createChildWorkItem } from "@tedix/db/queries/work-items/child-delegation";
import {
	verifiedActiveWorkActor,
	verifiedWorkItemCommentAuthor,
} from "../work-items-principal";
import {
	assertNativeStewardCloseout,
	normalizeNativeStewardCloseoutInput,
} from "./delegated-closeout";
import {
	ListWorkCliProjectionResultSchema,
	WorkCliBoardRowSchema,
	WorkCliResolveRowSchema,
	WorkCheckpointProjectionSchema,
} from "@tedix/api-contract/schemas/work-cli-projections";
import {
	type LaneDispatchPlan,
	isLaneReadyExecutorReference,
} from "@tedix/api-contract/schemas/work-execution";
import { WorkCaseSchema } from "@tedix/api-contract/schemas/work-cases";
import {
	WORK_ITEM_COMMENT_PAGE_SIZE,
	type WorkItemRelationEdge,
} from "@tedix/api-contract/schemas/work-items";
import { AUTHZ, withAuthorization } from "../../orpc-authorization";
import { isWorkReminder } from "../../../services/work-reminders";
import {
	defaultAccountableOwner,
	externalAgentWorkCreator,
	workItemCreationActor,
} from "./creation-actor";
import { getOrgGraphHealth } from "@tedix/db/queries/org-graph-health";
import {
	getProjectByIdForOrganization,
	listProjectNamesByIds,
} from "@tedix/db/queries/projects";
import {
	getWorkGraphHealth,
	runWorkGraphSteward,
} from "@tedix/db/queries/work-graph-steward";
import {
	WorkItemSourceError,
	attachWorkItemSource,
	getSourceFreshness,
	listTombstoneCandidateSources,
	listWorkItemSources,
	markMissingSources,
	tombstoneMissingSources,
} from "@tedix/db/queries/work-item-sources";
import { listWorkActivity } from "@tedix/db/queries/work-items/activity";
import {
	listWorkCasesForWorkItem,
	listWorkItemEpicMemberships,
} from "@tedix/db/queries/work-items/cases";
import {
	listLiveWorkAttemptHolders,
	listLatestWorkAttemptSummaries,
} from "@tedix/db/queries/work-items/attempt-reads";
import {
	listWorkItemChecklistStates,
	listWorkItemCommentPage,
} from "@tedix/db/queries/work-items/comments";
import { createWorkItem } from "@tedix/db/queries/work-items/crud";
import {
	getWorkItemBySourceIntentId,
	getWorkItemsByIds,
	listWorkItemsPage,
} from "@tedix/db/queries/work-items/work-item-reads";
import { listWorkItemEvidence } from "@tedix/db/queries/work-items/evidence";
import {
	assertValidWorkItemProject,
	resolveWorkItemPurpose,
	WorkItemProjectError,
	WorkItemPurposeError,
} from "@tedix/db/queries/work-items/purpose";
import {
	listActiveWorkItemBlockers,
	listWorkItemRelations,
} from "@tedix/db/queries/work-items/relations";
import { toJsonRecord } from "@tedix/db/utils/json";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	prepareFactoryCycle,
	replayFactoryCycle,
} from "../../../services/factory-cycle";
import { resolveWorkEvidenceRow } from "../../../services/work-evidence-resolution";
import { readWorkListPage } from "../../../services/work-list-readiness";
import { requireOrgId } from "../../org-scope";
import { ErrorCodes, createError } from "../../orpc";
import {
	canShowEscalatedReviewDecision,
	canShowHistoricalCheckRequest,
	canShowWorkItemCompletion,
} from "./operator-policy";
import {
	assertActiveWorkItemOwner,
	assertOwnerSetLaneExecution,
	assertWorkItemAccess,
	authOs,
	ownerHeldRiskLevel,
	rethrowWorkControlError,
	rethrowWorkItemWriteError,
} from "./policy-helpers";

function rethrowWorkItemContextError(error: unknown): never {
	if (error instanceof WorkItemProjectError) {
		throw createError(
			error.code === "not_found" ? ErrorCodes.NOT_FOUND : ErrorCodes.FORBIDDEN,
			error.message,
		);
	}
	if (error instanceof WorkItemPurposeError) {
		throw createError(
			error.code === "objective_not_found"
				? ErrorCodes.NOT_FOUND
				: error.code === "objective_wrong_org"
					? ErrorCodes.FORBIDDEN
					: ErrorCodes.BAD_REQUEST,
			error.message,
		);
	}
	rethrowWorkControlError(error);
}

/** Provenance a tedi's open_work_item chat tool stamps; its retries replay. */
const OPEN_WORK_ITEM_SOURCE = "tedi.open_work_item";

export const createProcedure = authOs.create.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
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
				workClass: input.workClass,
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
			return await createWorkItem(context.db, {
				id: crypto.randomUUID(),
				orgId,
				createdBy,
				title: input.title,
				description: input.description,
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
				sourceIntentId: input.sourceIntentId,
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

function groupWorkItemRelationships(
	rows: readonly { workItemId: string; id: string; title: string }[],
) {
	const grouped = new Map<string, { id: string; title: string }[]>();
	for (const { workItemId, id, title } of rows) {
		const group = grouped.get(workItemId) ?? [];
		group.push({ id, title });
		grouped.set(workItemId, group);
	}
	return grouped;
}

/**
 * A run blocker can point at a system request addressed to a different
 * principal. Its id is for readiness evaluation. Readers discover actionable
 * request ids through the participant-scoped Work request lists.
 */
function workItemReadOutput<T extends { metadata: unknown }>(item: T): T {
	const metadata = item.metadata;
	if (!isRecord(metadata) || !isRecord(metadata.runBlock)) return item;
	const { interactionId: _interactionId, ...runBlock } = metadata.runBlock;
	return { ...item, metadata: { ...metadata, runBlock } };
}

const workList = authOs.list.use((options, input, done) =>
	input?.includeRelationships
		? AUTHZ.messagingRead(options, input, done)
		: options.next(),
);

export const listProcedure = workList.handler(async ({ input, context }) => {
	const orgId = requireOrgId(context);
	const limit = input?.limit ?? 50;
	const offset = input?.offset ?? 0;
	// Every filter is applied in SQL and `total` is an exact COUNT(*) over the
	// filtered set. This used to prefetch 1,000 rows and filter/page them in
	// memory, which made `total` the window size and hid every row older than
	// the newest 1,000 of its disposition from `idPrefix`.
	const { data, total, readiness, readinessCounts, readyByProject } =
		await readWorkListPage(
			context.db,
			{
				orgId,
				disposition: input?.disposition,
				excludeDisposition: input?.excludeDisposition,
				openOnly: input?.openOnly,
				withoutWorkGroup: input?.withoutWorkGroup,
				goalId: input?.goalId,
				executor: input?.executor,
				executorType: input?.executorType,
				dispatchReadyOnly: input?.dispatchReadyOnly,
				workKind: input?.workKind,
				projectId: input?.projectId,
				epicId: input?.epicId,
				objectiveId: input?.objectiveId,
				workClass: input?.workClass,
				accountableOwnerId: input?.accountableOwnerId,
				objectiveLinked: input?.objectiveLinked,
				parentWorkItemId: input?.parentWorkItemId,
				idPrefix: input?.idPrefix,
				titleContains: input?.titleContains,
				priority: input?.priority,
				customerVisiblePreFilter: input?.customerVisibleOnly,
				mattersThrough: input?.mattersThrough,
				needsProject: input?.needsProject,
				awaitingApprovalBy:
					input?.awaitingApprovalBy === "me"
						? context.authType === "user" && context.user?.sub
							? context.user.sub
							: // No person is calling, so nothing waits for "me".
								"-"
						: input?.awaitingApprovalBy,
				changedSince: input?.changedSince,
				changedUntil: input?.changedUntil,
				openOrFinishedSince: input?.openOrFinishedSince,
				sortBy: input?.sortBy,
				limit,
				offset,
			},
			{
				filter: input?.readiness,
				waitingFor: input?.waitingFor,
				includeWaitingFor: input?.includeWaitingFor,
				rows:
					input?.includeReadiness === true ||
					input?.includeWaitingFor === true ||
					input?.readiness !== undefined,
				counts: input?.includeReadiness === true,
				reasonCounts: input?.includeReadiness === true,
				includeCapabilityBlockers: input?.includeCapabilityBlockers,
				groupReadyByProject: input?.groupReadyByProject,
			},
		);
	// Who holds each row, in one extra org-scoped read rather than a join —
	// see listLiveWorkAttemptHolders for why a join here is a D1 hazard. A row
	// with no live Attempt gets an explicit null so "nobody holds this" is
	// distinguishable from "this server does not report holders".
	const workItemIds = data.map((item) => item.id);
	const includeRelationships =
		input?.includeRelationships && workItemIds.length > 0;
	const [holders, latest, epicRows, blockerRows, runCosts, projectNames] =
		await Promise.all([
			listLiveWorkAttemptHolders(context.db, { orgId }),
			listLatestWorkAttemptSummaries(context.db, {
				orgId,
				workItemIds,
				includeDelivery: input?.includeDelivery,
				includeCommitProof: input?.includeCommitProof,
				includeFirstStart: input?.openOrFinishedSince !== undefined,
			}),
			includeRelationships
				? listWorkItemEpicMemberships(context.db, orgId, workItemIds)
				: [],
			includeRelationships
				? listActiveWorkItemBlockers(
						context.db,
						orgId,
						data
							.filter(
								(item) =>
									item.disposition === "proposed" ||
									item.disposition === "accepted",
							)
							.map((item) => item.id),
					)
				: [],
			input?.includeCost
				? sumWorkItemRunCosts(context.db, { orgId, workItemIds })
				: undefined,
			listProjectNamesByIds(context.db, {
				orgId,
				projectIds: data.flatMap((item) =>
					item.projectId ? [item.projectId] : [],
				),
			}),
		]);
	const epics = groupWorkItemRelationships(epicRows);
	const blockers = groupWorkItemRelationships(blockerRows);
	return {
		data: data.map((item) => {
			const { firstAttemptStartedAt, ...latestAttempt } = latest.get(
				item.id,
			) ?? { firstAttemptStartedAt: null };
			return {
				...workItemReadOutput(item),
				projectName: item.projectId
					? (projectNames.get(item.projectId) ?? null)
					: null,
				...(input?.includeReadiness ||
				input?.includeWaitingFor ||
				input?.readiness ||
				input?.waitingFor
					? { readiness: readiness.get(item.id) ?? null }
					: {}),
				...(includeRelationships
					? {
							epics: epics.get(item.id) ?? [],
							blockers: blockers.get(item.id) ?? [],
						}
					: {}),
				...(input?.openOrFinishedSince
					? { firstAttemptStartedAt: firstAttemptStartedAt ?? null }
					: {}),
				...(runCosts
					? {
							runCost: runCosts.get(item.id) ?? {
								usd: null,
								runs: 0,
								unreported: 0,
							},
						}
					: {}),
				activeAttempt: holders.get(String(item.id)) ?? null,
				latestAttempt: "attemptId" in latestAttempt ? latestAttempt : null,
				reviewExecutorId: item.reviewWorkItemId
					? (holders.get(item.reviewWorkItemId)?.executorId ?? null)
					: null,
			};
		}),
		pagination: {
			limit,
			offset,
			total,
			hasMore: offset + data.length < total,
		},
		...(readinessCounts ? { readinessCounts } : {}),
		...(readyByProject ? { readyByProject } : {}),
	};
});

export const getManyProcedure = authOs.getMany
	.use(withAuthorization("tedis:read", "mcp:work.read"))
	.handler(async ({ input, context }) => {
		const ids = [...new Set(input.ids.map((id) => id.toLowerCase()))];
		const rows = await getWorkItemsByIds(context.db, {
			orgId: requireOrgId(context),
			ids,
		});
		const byId = new Map(rows.map((row) => [row.id, row]));
		return {
			items: ids.flatMap((id) => {
				const row = byId.get(id);
				return row ? [workItemReadOutput(row)] : [];
			}),
			missingIds: ids.filter((id) => !byId.has(id)),
		};
	});

function workRelationEdge({
	id,
	fromWorkItemId,
	toWorkItemId,
	relationType,
	createdAt,
}: WorkItemRelationEdge) {
	return { id, fromWorkItemId, toWorkItemId, relationType, createdAt };
}

export const getByIdProcedure = authOs.getById.handler(
	async ({ input, context }) => {
		const request =
			input.nativeStewardCloseout !== undefined
				? normalizeNativeStewardCloseoutInput({
						nativeStewardCloseout: input.nativeStewardCloseout,
					})
				: { id: input.id, nativeStewardCloseout: undefined };
		if (request.nativeStewardCloseout)
			await assertNativeStewardCloseout(context, {
				id: request.id,
				nativeStewardCloseout: request.nativeStewardCloseout,
			});
		let id = request.id.toLowerCase();
		if (id.length !== 36) {
			const matches = await listWorkItemsPage(context.db, {
				orgId: requireOrgId(context),
				idPrefix: id,
				limit: 10,
			});
			if (matches.total === 0)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"No Work Item matches this prefix in this organization",
				);
			if (matches.total !== 1)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Ambiguous Work prefix (${matches.total} matches). Use a canonical id: ${matches.data.map((item) => item.id).join(", ")}`,
				);
			id = matches.data[0]!.id;
		}
		const workItem = await assertWorkItemAccess(context, id);
		const commentScope = { orgId: workItem.orgId, workItemId: id };
		const commentPageInput = {
			...commentScope,
			limit: WORK_ITEM_COMMENT_PAGE_SIZE,
			withTotal: true,
		};
		if ("view" in input && input.view) {
			return {
				workItem: workItemReadOutput(workItem),
				...(input.view === "comments"
					? await listWorkItemCommentPage(context.db, commentPageInput)
					: { comments: [], commentCount: null, commentsNextCursor: null }),
				project: null,
				epics: [],
				evidence: [],
				evidenceNextCursor: null,
			};
		}
		const relationLimit = 50;
		const checklistKeys =
			workItem.description
				?.split(/\r?\n/)
				.flatMap((line, index) =>
					/\[[ xX]\]/.test(line) ? [`${index}:${line}`] : [],
				) ?? [];
		const [
			commentPage,
			checklistStates,
			evidencePage,
			project,
			epics,
			relations,
		] = await Promise.all([
			listWorkItemCommentPage(context.db, commentPageInput),
			checklistKeys.length
				? listWorkItemChecklistStates(context.db, {
						...commentScope,
						keys: checklistKeys,
					})
				: [],
			listWorkItemEvidence(context.db, {
				orgId: workItem.orgId,
				workItemId: id,
				limit: 100,
			}),
			workItem.projectId
				? getProjectByIdForOrganization(
						context.db,
						workItem.orgId,
						workItem.projectId,
					)
				: undefined,
			listWorkCasesForWorkItem(context.db, {
				orgId: workItem.orgId,
				workItemId: id,
			}),
			listWorkItemRelations(context.db, {
				orgId: workItem.orgId,
				workItemId: id,
				limit: relationLimit + 1,
			}),
		]);
		return {
			workItem: workItemReadOutput(workItem),
			relationPage: {
				relations: relations.slice(0, relationLimit).map(workRelationEdge),
				truncated: relations.length > relationLimit,
			},
			canComplete: await canShowWorkItemCompletion(
				context,
				workItem,
				project ?? null,
			),
			canDecideEscalatedReview: await canShowEscalatedReviewDecision(
				context,
				workItem,
			),
			canRequestCheck: await canShowHistoricalCheckRequest(context, workItem),
			project: project
				? {
						id: project.id,
						name: project.name,
						description: project.description,
					}
				: null,
			epics: epics.map(({ metadata: _metadata, ...epic }) =>
				WorkCaseSchema.parse(epic),
			),
			...commentPage,
			checklistStates,
			ownCommentIds: await ownCommentIds(
				context,
				workItem.orgId,
				commentPage.comments,
			),
			evidence: await Promise.all(
				evidencePage.data.map((row) => resolveWorkEvidenceRow(context, row)),
			),
			evidenceNextCursor: evidencePage.nextCursor
				? {
						at: evidencePage.nextCursor.submittedAt,
						id: evidencePage.nextCursor.id,
					}
				: null,
		};
	},
);

export const listCommentsProcedure = authOs.listComments
	.use(withAuthorization("tedis:read", "mcp:work.read"))
	.handler(async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(
			context,
			input.id.toLowerCase(),
		);
		const { comments, commentsNextCursor } = await listWorkItemCommentPage(
			context.db,
			{
				orgId: workItem.orgId,
				workItemId: workItem.id,
				limit: WORK_ITEM_COMMENT_PAGE_SIZE,
				cursor: input.cursor,
			},
		);
		return {
			comments,
			commentsNextCursor,
			ownCommentIds: await ownCommentIds(context, workItem.orgId, comments),
		};
	});

/** Comments the caller wrote; a caller with no comment identity owns none. */
async function ownCommentIds(
	context: Parameters<typeof verifiedWorkItemCommentAuthor>[0],
	orgId: string,
	comments: { id: string; authorType: string; authorId: string | null }[],
): Promise<string[]> {
	const author = await verifiedWorkItemCommentAuthor(
		context,
		orgId,
		undefined,
	).catch(() => null);
	if (!author?.authorId) return [];
	return comments
		.filter(
			(comment) =>
				comment.authorType === author.authorType &&
				comment.authorId === author.authorId,
		)
		.map((comment) => comment.id);
}

export const getWorkGraphHealthProcedure = authOs.getWorkGraphHealth.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const report = await getWorkGraphHealth(context.db, {
			orgId,
			projectId: input.projectId,
			idleThresholdDays: input.idleThresholdDays,
			dupThreshold: input.dupThreshold,
			scanCap: input.scanCap,
			now: new Date().toISOString(),
		});
		return report;
	},
);

export const runWorkGraphStewardProcedure = authOs.runWorkGraphSteward.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const outcome = await runWorkGraphSteward(context.db, {
			orgId,
			now: new Date().toISOString(),
			apply: input.apply,
			projectId: input.projectId,
			idleThresholdDays: input.idleThresholdDays,
			dupThreshold: input.dupThreshold,
			scanCap: input.scanCap,
			actions: input.actions,
			limit: input.limit,
		});
		return outcome;
	},
);

export const getOrgGraphHealthProcedure = authOs.getOrgGraphHealth.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const report = await getOrgGraphHealth(context.db, {
			orgId,
			projectId: input.projectId,
			limit: input.limit,
			now: new Date().toISOString(),
		});
		return report;
	},
);

export const listRelationsProcedure = authOs.listRelations.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const limit = input.limit ?? 200;
		const relations = await listWorkItemRelations(context.db, {
			orgId,
			projectId: input.projectId,
			workItemId: input.workItemId?.toLowerCase(),
			limit: limit + 1,
			offset: input.offset,
		});
		return {
			relations: relations.slice(0, limit).map(workRelationEdge),
			truncated: relations.length > limit,
		};
	},
);

/**
 * Who attached this source. Kept coarse on purpose — it answers "which surface
 * put this in the graph" for provenance, not "which principal", which the audit
 * log already owns.
 */
function describeSourceAttribution(context: {
	authType?: string;
	tediId?: string | null;
}): string {
	const tediId = context.tediId?.trim();
	if (tediId) return `tedi:${tediId}`;
	return context.authType ? `auth:${context.authType}` : "system";
}

const SOURCE_OWNER_NOT_FOUND_MESSAGE =
	"Project or Work Item not found in this organization; check the id";

export const attachWorkItemSourceProcedure =
	authOs.attachWorkItemSource.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		try {
			const source = await attachWorkItemSource(context.db, {
				id: crypto.randomUUID(),
				orgId,
				projectId: input.projectId ?? null,
				workItemId: input.workItemId ?? null,
				provider: input.provider,
				externalId: input.externalId,
				kind: input.kind,
				externalUrl: input.externalUrl ?? null,
				title: input.title ?? null,
				contentHash: input.contentHash ?? null,
				attributedTo: describeSourceAttribution(context),
				metadata: input.metadata,
				now: new Date().toISOString(),
			});
			return { source };
		} catch (error) {
			if (error instanceof WorkItemSourceError) {
				if (error.reason === "no_owner")
					throw createError(ErrorCodes.BAD_REQUEST, error.message);
				if (
					error.reason === "owner_not_found" ||
					error.reason === "owner_wrong_org"
				)
					throw createError(
						ErrorCodes.NOT_FOUND,
						SOURCE_OWNER_NOT_FOUND_MESSAGE,
					);
			}
			throw error;
		}
	});

export const listWorkItemSourcesProcedure = authOs.listWorkItemSources.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const limit = input.limit ?? 100;
		const offset = input.offset ?? 0;
		const [{ data, total }, freshness] = await Promise.all([
			listWorkItemSources(context.db, {
				orgId,
				projectId: input.projectId,
				workItemId: input.workItemId,
				provider: input.provider,
				includeTombstoned: input.includeTombstoned,
				limit,
				offset,
			}),
			getSourceFreshness(context.db, {
				orgId,
				projectId: input.projectId,
				workItemId: input.workItemId,
				provider: input.provider,
			}),
		]);
		return {
			data,
			pagination: { limit, offset, total, hasMore: offset + limit < total },
			freshness,
		};
	},
);

export const reconcileWorkItemSourcesProcedure =
	authOs.reconcileWorkItemSources.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const now = new Date().toISOString();

		// A dry run answers "what would this sweep retire" without touching state —
		// the safe way to check a connector's output before letting it mark an
		// engagement's context missing.
		if (input.dryRun) {
			const [{ marked }, { tombstoned }, freshness] = await Promise.all([
				markMissingSources(
					context.db,
					{
						orgId,
						provider: input.provider,
						projectId: input.projectId,
						seenExternalIds: input.seenExternalIds,
						now,
					},
					{ dryRun: true },
				),
				listTombstoneCandidateSources(context.db, {
					orgId,
					provider: input.provider,
					projectId: input.projectId,
					graceHours: input.graceHours,
					now,
				}),
				getSourceFreshness(context.db, {
					orgId,
					projectId: input.projectId,
				}),
			]);
			return { markedMissing: marked, tombstoned, dryRun: true, freshness };
		}

		const { marked } = await markMissingSources(context.db, {
			orgId,
			provider: input.provider,
			projectId: input.projectId,
			seenExternalIds: input.seenExternalIds,
			now,
		});
		const { tombstoned } = await tombstoneMissingSources(context.db, {
			orgId,
			provider: input.provider,
			projectId: input.projectId,
			graceHours: input.graceHours,
			now,
		});
		const freshness = await getSourceFreshness(context.db, {
			orgId,
			projectId: input.projectId,
		});
		return {
			markedMissing: marked,
			tombstoned,
			dryRun: false,
			freshness,
		};
	});

export const listActivityProcedure = authOs.listActivity.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const result = await listWorkActivity(context.db, {
			orgId,
			viewerUserId: context.authType === "user" ? context.userId : undefined,
			cursor: input.cursor,
			afterSequence: input.afterSequence,
			workItemId: input.workItemId,
			projectId: input.projectId,
			objectiveId: input.objectiveId,
			eventTypes: input.eventTypes,
			limit: input.limit,
		});
		return {
			...result,
			events: result.events.map(({ workItemStatus, ...event }) => ({
				...event,
				workItemDisposition: workItemStatus,
			})),
		};
	},
);

const cliReadOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Each read is scoped to the verified organization; record reads additionally assert Work Item access",
		},
		"mcp:work.read",
	),
);
export const listCliProjectionProcedure = cliReadOs.listCliProjection.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const withReadiness =
			input.view === "board" &&
			(input.includeReadiness === true || input.readiness !== undefined);
		const page = await readWorkListPage(
			context.db,
			{
				orgId,
				disposition: input.disposition,
				workKind: input.workKind,
				projectId: input.projectId,
				epicId: input.epicId,
				parentWorkItemId: input.parentWorkItemId,
				objectiveId: input.objectiveId,
				workClass: input.workClass,
				executor: input.executor,
				executorType: input.executorType,
				idPrefix: input.idPrefix,
				titleContains: input.titleContains,
				searchText: input.searchText,
				customerVisiblePreFilter: input.customerVisibleOnly,
				changedSince: input.changedSince,
				changedUntil: input.changedUntil,
				limit: input.limit,
				offset: input.offset,
			},
			{
				filter: input.readiness,
				rows: withReadiness,
				reasonCounts: input.includeReadinessReasons,
				includeCapabilityBlockers:
					input.view === "board" && input.includeCapabilityBlockers,
				// Counting evaluates every accepted match, so only accepted lists pay for it.
				counts:
					withReadiness &&
					(input.disposition === "accepted" || input.readiness !== undefined),
			},
		);
		const pagination = {
			limit: input.limit,
			offset: input.offset,
			total: page.total,
			hasMore: input.offset + page.data.length < page.total,
		};
		if (input.view === "resolve")
			return ListWorkCliProjectionResultSchema.parse({
				view: input.view,
				data: page.data.map((row) =>
					WorkCliResolveRowSchema.strip().parse(row),
				),
				pagination,
			});
		const holders = await listLiveWorkAttemptHolders(context.db, {
			orgId,
			workItemIds: page.data.map((row) => row.id),
		});
		return ListWorkCliProjectionResultSchema.parse({
			view: input.view,
			data: page.data.map((row) => {
				const holder = holders.get(row.id);
				return WorkCliBoardRowSchema.strip().parse({
					...row,
					activeAttempt: holder
						? {
								agentSession: holder.agentSession,
								executorId: holder.executorId,
							}
						: null,
					...(withReadiness
						? { readiness: page.readiness.get(row.id) ?? null }
						: {}),
				});
			}),
			pagination,
			...(page.readinessCounts
				? { readinessCounts: page.readinessCounts }
				: {}),
		});
	},
);
export const getCheckpointProjectionProcedure =
	cliReadOs.getCheckpointProjection.handler(async ({ input, context }) =>
		WorkCheckpointProjectionSchema.strip().parse(
			await assertWorkItemAccess(context, input.id),
		),
	);
