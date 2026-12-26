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
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { excludedAgentReviewProjectId } from "../../../services/agent-review-access";
import { readWorkListPage } from "../../../services/work-list-readiness";
import { requireOrgId } from "../../org-scope";
import { authOs } from "./work-authorization";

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
export function workItemReadOutput<T extends { metadata: unknown }>(
	item: T,
): T {
	const metadata = item.metadata;
	if (!isRecord(metadata) || !isRecord(metadata.runBlock)) return item;
	const {
		interactionId: _interactionId,
		expiryRetryOf,
		expiryClosedBy,
		...runBlock
	} = metadata.runBlock;
	return {
		...item,
		metadata: {
			...metadata,
			runBlock: {
				...runBlock,
				...(typeof expiryRetryOf === "string" ? { expiryRetried: true } : {}),
				...(typeof expiryClosedBy === "string"
					? { closedAfterRequestExpiry: true }
					: {}),
			},
		},
	};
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
				excludeProjectId,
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
