import {
	ListWorkCliProjectionResultSchema,
	WorkCliBoardRowSchema,
	WorkCliResolveRowSchema,
	WorkCheckpointProjectionSchema,
} from "@tedix/api-contract/schemas/work-cli-projections";
import { withAuthorization } from "../../orpc-authorization";
import { listLiveWorkAttemptHolders } from "@tedix/db/queries/work-items/attempt-reads";
import { readWorkListPage } from "../../../services/work-list-readiness";
import { excludedAgentReviewProjectId } from "../../../services/agent-review-access";
import { requireOrgId } from "../../org-scope";
import { assertWorkItemAccess } from "./access-guards";
import { authOs } from "./work-authorization";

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
				excludeProjectId: await excludedAgentReviewProjectId(context, orgId),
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
				includeWaitingFor: withReadiness,
				reasonCounts: input.includeReadinessReasons,
				includeCapabilityBlockers:
					input.view === "board" && input.includeCapabilityBlockers,
				// Counting evaluates every accepted match, so only a caller that asks pays for it.
				counts:
					withReadiness &&
					input.includeReadinessReasons === true &&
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
