import { call } from "@orpc/server";
import { sumWorkItemRunCosts } from "@tedix/db/queries/work-items/work-run-costs";
import { AUTHZ, withAuthorization } from "../../orpc-authorization";
import { listProjectNamesByIds } from "@tedix/db/queries/projects/crud";
import { listWorkItemEpicMemberships } from "@tedix/db/queries/work-items/case-items";
import {
	listLiveWorkAttemptHolders,
	listLatestWorkAttemptSummaries,
} from "@tedix/db/queries/work-items/attempt-reads";
import { getWorkItemsByIds } from "@tedix/db/queries/work-items/work-item-reads";
import { listActiveWorkItemBlockers } from "@tedix/db/queries/work-items/relations";
import { workItemReadOutput } from "./work-item-read-output";
import { excludedAgentReviewProjectId } from "../../../services/agent-review-access";
import { resolveOsWorkspaceContentViewer } from "../../../services/os-workspace-visibility";
import { readWorkListPage } from "../../../services/work-list-readiness";
import { requireOrgId, withOrg } from "../../org-scope";
import { createError, ErrorCodes } from "../../orpc";
import { searchWorkItemContent } from "@tedix/db/queries/work-items/work-item-search";
import { authOs } from "./work-authorization";
import { verifiedActiveUserMembership } from "../work-items-user-membership";
import { requireWorkspace } from "../workspace-guards";
import { workspaceTaskIntentPrefix } from "@tedix/api-contract/utils/workspace-task-intent";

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

const workList = authOs.list.use((options, input, done) =>
	input?.includeRelationships
		? AUTHZ.messagingRead(options, input, done)
		: options.next(),
);

export const listProcedure = workList.handler(async ({ input, context }) => {
	const orgId = requireOrgId(context);
	const workspaceId = input?.workspaceId;
	if (workspaceId) await requireWorkspace(context, workspaceId);
	let sourceDocumentId: string | undefined;
	if (input?.sourceDocumentId) {
		const { outputsGet } = await import("../os-output-reads");
		const { output } = await call(
			outputsGet,
			{ outputId: input.sourceDocumentId },
			{ context },
		);
		if (output.kind !== "document")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The source must be a document",
			);
		sourceDocumentId = output.id;
	}
	const limit = input?.limit ?? 50;
	const offset = input?.offset ?? 0;
	const excludeProjectId = await excludedAgentReviewProjectId(context, orgId);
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
				sourceDocumentId,
				sourceIntentPrefix: workspaceId
					? workspaceTaskIntentPrefix(workspaceId)
					: undefined,
				excludeProjectId,
				epicId: input?.epicId,
				objectiveId: input?.objectiveId,
				workClass: input?.workClass,
				accountableOwnerId: input?.accountableOwnerId,
				objectiveLinked: input?.objectiveLinked,
				parentWorkItemId: input?.parentWorkItemId,
				idPrefix: input?.idPrefix,
				titleContains: input?.titleContains,
				workspaceViewer:
					input?.titleContains || input?.idPrefix
						? await resolveOsWorkspaceContentViewer(context)
						: undefined,
				priority: input?.priority,
				customerVisiblePreFilter: input?.customerVisibleOnly,
				mattersThrough: input?.mattersThrough,
				overdueBefore: input?.overdueBefore,
				dueDays: input?.dueDays,
				needsProject: input?.needsProject,
				awaitingApprovalBy:
					input?.awaitingApprovalBy === "me"
						? context.authType === "user" && context.user?.sub
							? (await verifiedActiveUserMembership(context, orgId)).userId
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
	const reviewWorkItemIds = data.flatMap((item) =>
		item.reviewWorkItemId ? [item.reviewWorkItemId] : [],
	);
	const includeRelationships =
		input?.includeRelationships && workItemIds.length > 0;
	const [holders, latest, epicRows, blockerRows, runCosts, projectNames] =
		await Promise.all([
			listLiveWorkAttemptHolders(context.db, {
				orgId,
				workItemIds: [...workItemIds, ...reviewWorkItemIds],
			}),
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

export const searchContentProcedure = authOs.searchContent
	.use(withAuthorization("tedis:read", "mcp:work.read"))
	.use(withOrg)
	.handler(async ({ context, input }) =>
		searchWorkItemContent(context.db, {
			...input,
			orgId: context.organizationId,
			workspaceViewer: await resolveOsWorkspaceContentViewer(context),
			excludeProjectId: await excludedAgentReviewProjectId(
				context,
				context.organizationId,
			),
		}),
	);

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
