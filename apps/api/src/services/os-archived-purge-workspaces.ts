import { listOsShareResourceIdsWithActiveLinks } from "@tedix/db/queries/os-shares";
import { listArchivedOsWorkspacePurgeCandidates } from "@tedix/db/queries/os-workspaces/archived-purge";
import { listOsIdsWithCollaborationProposals } from "@tedix/db/queries/os-workspaces/collaboration";
import { deleteOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { hasProviderInstallationForWorkspace } from "@tedix/db/queries/provider-installations";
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
import { assertOsWorkspaceVisible } from "./os-workspace-visibility";
import { deleteObjectWorkspaceDocuments } from "./workspace-document-delete";

// Deletes are D1 writes and D1 runs one query at a time per database: eight
// concurrent workspace deletes overloaded it live and failed other requests.
const WORKSPACE_CONCURRENCY = 1;

/** Same rules as `osWorkspaces.workspaces.delete`. */
export async function purgeWorkspaces(run: PurgeRun, tally: KindTally) {
	const { context, organizationId } = run;
	while (run.budget.take(3)) {
		const page = await listArchivedOsWorkspacePurgeCandidates(db(context), {
			organizationId,
			afterId: tally.cursor,
			archivedBefore: run.archivedBefore,
			limit: PAGE_SIZE,
		});
		if (page.length === 0) {
			tally.finished = true;
			return;
		}
		const ids = page.map((workspace) => workspace.id);
		const [withProposals, withShares] = await Promise.all([
			listOsIdsWithCollaborationProposals(db(context), {
				organizationId,
				by: "workspace",
				ids,
			}),
			listOsShareResourceIdsWithActiveLinks(db(context), {
				organizationId,
				resourceType: "workspace",
				resourceIds: ids,
			}),
		]);
		const deleted: string[] = [];
		let stopped = false;
		const handle = async (workspace: (typeof page)[number]) => {
			const scope = { organizationId, workspaceId: workspace.id };
			if (
				workspace.visibility === "private" &&
				!(await canSee(() =>
					assertOsWorkspaceVisible(
						context,
						workspace,
						"OS workspace not found",
						{ ownerOnly: true },
					),
				))
			) {
				tally.skip(workspace.id, "not_visible");
			} else if (withProposals.has(workspace.id)) {
				tally.skip(workspace.id, "collaboration_history");
			} else if (withShares.has(workspace.id)) {
				tally.skip(workspace.id, "active_share_links");
			} else if (
				await hasProviderInstallationForWorkspace(db(context), scope)
			) {
				tally.skip(workspace.id, "partner_installation");
			} else {
				tally.pass(workspace.id);
				if (run.dryRun) return;
				try {
					await deleteObjectWorkspaceDocuments(
						db(context),
						scope,
						context.env.SKILL_ARTIFACTS,
					);
					if (
						await deleteOsWorkspace(db(context), {
							...scope,
							preferenceNamespace: run.workspacePreferenceNamespace,
						})
					) {
						tally.deleted++;
						deleted.push(workspace.id);
					} else tally.unpass(workspace.id, "failed");
				} catch (error) {
					if (isDatabaseBusy(error)) throw error;
					// An installation may have been attached after the check.
					const reason = (await hasProviderInstallationForWorkspace(
						db(context),
						scope,
					).catch(() => false))
						? "partner_installation"
						: "failed";
					console.warn("[OsArchivedPurge] workspace delete failed", {
						purgeId: run.purgeId,
						workspaceId: workspace.id,
						exception: safeExceptionTopology(error),
					});
					tally.unpass(workspace.id, reason);
				}
			}
		};
		try {
			// Each workspace is checked and deleted on its own, so a few run at once.
			for (let i = 0; i < page.length && !stopped; i += WORKSPACE_CONCURRENCY) {
				const chunk: typeof page = [];
				for (const workspace of page.slice(i, i + WORKSPACE_CONCURRENCY)) {
					const isPrivate = workspace.visibility === "private";
					if (!run.budget.take((isPrivate ? 2 : 0) + (run.dryRun ? 1 : 6))) {
						stopped = true;
						break;
					}
					chunk.push(workspace);
				}
				stopped = await settleChunk(
					run,
					tally,
					chunk.map((workspace) => workspace.id),
					chunk.map(handle),
				);
			}
		} finally {
			await recordDeletions(
				run,
				"os.workspace.deleted",
				"os_workspace",
				deleted,
			);
		}
		if (stopped) return;
		if (page.length < PAGE_SIZE) {
			tally.finished = true;
			return;
		}
	}
}
