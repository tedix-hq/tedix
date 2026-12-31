import { workspaceIdFromTaskIntent } from "@tedix/api-contract/schemas/work-item-record";
import { attachWorkItemSource } from "@tedix/db/queries/work-item-sources/attach";
import { getSourceFreshness } from "@tedix/db/queries/work-item-sources/reads";
import {
	listTombstoneCandidateSources,
	markMissingSources,
	removeWorkItemSource,
	tombstoneMissingSources,
} from "@tedix/db/queries/work-item-sources/reconcile";
import { WorkItemSourceError } from "@tedix/db/queries/work-item-sources/types";
import { requireOrgId } from "../../org-scope";
import { ErrorCodes, createError } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { verifiedActiveWorkActor } from "../work-items-principal";
import { requireTaskWorkspace } from "./task-workspace";
import { authOs } from "./work-authorization";
import { assertWorkItemAccess } from "./access-guards";
import { describeSourceAttribution } from "./work-graph-reads";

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

export const removeWorkItemSourceProcedure = authOs
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"An active Work actor must have build access for a task in a workspace",
			},
			"mcp:work.write",
		),
	)
	.removeWorkItemSource.handler(async ({ input, context }) => {
		const item = await assertWorkItemAccess(context, input.workItemId);
		await verifiedActiveWorkActor(
			context,
			item.orgId,
			"Removing a task source",
		);
		const workspaceId = workspaceIdFromTaskIntent(item.sourceIntentId);
		if (workspaceId)
			await requireTaskWorkspace(
				context,
				item.orgId,
				workspaceId,
				"Removing a task source",
			);
		const removed = await removeWorkItemSource(context.db, {
			orgId: item.orgId,
			workItemId: item.id,
			sourceId: input.sourceId,
			now: new Date().toISOString(),
		});
		return { removed };
	});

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
