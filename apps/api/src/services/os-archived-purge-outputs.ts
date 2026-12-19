import { listOsShareResourceIdsWithActiveLinks } from "@tedix/db/queries/os-shares";
import { listArchivedOsOutputPurgeCandidateIds } from "@tedix/db/queries/os-workspaces/archived-purge";
import { listOsIdsWithCollaborationProposals } from "@tedix/db/queries/os-workspaces/collaboration";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	canSee,
	db,
	isDatabaseBusy,
	type KindTally,
	PAGE_SIZE,
	type PurgeRun,
	recordDeletions,
	settleChunk,
} from "./os-archived-purge-batch";
import { assertOsWorkspaceChildVisible } from "./os-workspace-visibility";
import { getOsOutput } from "./workspace-output-storage-reads";
import { deleteOsOutput } from "./workspace-output-storage-writes";

const OUTPUT_CONCURRENCY = 4;

/** Same rules as `osWorkspaces.outputs.delete`. */
export async function purgeOutputs(run: PurgeRun, tally: KindTally) {
	const { context, organizationId } = run;
	const visibleWorkspaces = new Map<string, Promise<boolean>>();
	while (run.budget.take(3)) {
		const ids = await listArchivedOsOutputPurgeCandidateIds(db(context), {
			organizationId,
			afterId: tally.cursor,
			archivedBefore: run.archivedBefore,
			limit: PAGE_SIZE,
		});
		if (ids.length === 0) {
			tally.finished = true;
			return;
		}
		const [withProposals, withShares] = await Promise.all([
			listOsIdsWithCollaborationProposals(db(context), {
				organizationId,
				by: "output",
				ids,
			}),
			listOsShareResourceIdsWithActiveLinks(db(context), {
				organizationId,
				resourceType: "output",
				resourceIds: ids,
			}),
		]);
		const deleted: string[] = [];
		let stopped = false;
		const visibleIn = (workspaceId: string) => {
			let visible = visibleWorkspaces.get(workspaceId);
			if (!visible) {
				visible = canSee(() =>
					assertOsWorkspaceChildVisible(
						context,
						organizationId,
						workspaceId,
						"OS output not found",
					),
				);
				visibleWorkspaces.set(workspaceId, visible);
			}
			return visible;
		};
		const handle = async (outputId: string) => {
			const output = await getOsOutput(db(context), {
				organizationId,
				outputId,
			});
			if (!output || output.status !== "archived") {
				tally.skip(outputId, "not_archived");
				return;
			}
			const visible = output.workspaceId
				? await visibleIn(output.workspaceId)
				: true;
			if (!visible) tally.skip(outputId, "not_visible");
			else if (withShares.has(outputId))
				tally.skip(outputId, "active_share_links");
			else if (withProposals.has(outputId))
				tally.skip(outputId, "collaboration_history");
			else {
				tally.pass(outputId);
				if (run.dryRun) return;
				try {
					if (await deleteOsOutput(db(context), { organizationId, outputId })) {
						tally.deleted++;
						deleted.push(outputId);
					} else tally.unpass(outputId, "failed");
				} catch (error) {
					if (isDatabaseBusy(error)) throw error;
					console.warn("[OsArchivedPurge] output delete failed", {
						purgeId: run.purgeId,
						outputId,
						exception: safeExceptionTopology(error),
					});
					tally.unpass(outputId, "failed");
				}
			}
		};
		try {
			// Each output is confirmed against its storage owner, often a workspace
			// object, so a few run at once instead of one round trip at a time.
			for (let i = 0; i < ids.length && !stopped; i += OUTPUT_CONCURRENCY) {
				const chunk: string[] = [];
				for (const outputId of ids.slice(i, i + OUTPUT_CONCURRENCY)) {
					if (!run.budget.take(run.dryRun ? 5 : 9)) {
						stopped = true;
						break;
					}
					chunk.push(outputId);
				}
				stopped = await settleChunk(run, tally, chunk, chunk.map(handle));
			}
		} finally {
			await recordDeletions(run, "os.output.deleted", "os_output", deleted);
		}
		if (stopped) return;
		if (ids.length < PAGE_SIZE) {
			tally.finished = true;
			return;
		}
	}
}
