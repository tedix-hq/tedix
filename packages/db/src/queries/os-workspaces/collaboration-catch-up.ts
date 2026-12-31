import {
	OsAppDraftContentSchema,
	type OsAppDraftContent,
} from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { hasAppConflictMarkers } from "@tedix/api-contract/utils/app-draft-merge";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { osGadgets } from "../../schema-pg/tables/os-apps";
import { osCollaborationProposals } from "../../schema-pg/tables/workspaces";
import type { OsCollaborationProposalRow } from "../../schema/os-collaboration-proposals";
import { announceOsWorkspaceChange } from "../os-workspace-events";
import {
	rebaseStaleAppProposal,
	type RebasedAppProposal,
} from "./collaboration-app-rebase";
import {
	mergeOsCollaborationProposalUnannounced,
	type CommitCollaborationOutput,
	type MergeOsCollaborationProposalResult,
} from "./collaboration-merge";
import type { OsCollaborationProposalScope } from "./collaboration";

export interface AppDraftCatchUpHooks {
	canPublish?: (content: OsAppDraftContent) => Promise<boolean>;
	onPublished?: (proposal: OsCollaborationProposalRow) => Promise<void>;
}

/** Reconcile against the latest pointer; a publish may itself advance it. */
export async function catchUpOsAppDrafts(
	db: DbQueryClient,
	scope: { organizationId: string; workspaceId: string; gadgetId: string },
	hooks: AppDraftCatchUpHooks = {},
): Promise<void> {
	const gadgetScope = and(
		eq(osGadgets.id, scope.gadgetId),
		eq(osGadgets.organizationId, scope.organizationId),
		eq(osGadgets.workspaceId, scope.workspaceId),
		eq(osGadgets.status, "active"),
	);
	for (;;) {
		const [gadget] = await db
			.select({ currentRevisionId: osGadgets.currentRevisionId })
			.from(osGadgets)
			.where(gadgetScope);
		const currentId = gadget?.currentRevisionId;
		if (!currentId) break;
		const waiting = await db
			.select()
			.from(osCollaborationProposals)
			.where(
				and(
					eq(osCollaborationProposals.organizationId, scope.organizationId),
					eq(osCollaborationProposals.workspaceId, scope.workspaceId),
					eq(osCollaborationProposals.documentType, "gadget"),
					eq(osCollaborationProposals.documentId, scope.gadgetId),
					inArray(osCollaborationProposals.status, ["accepted", "open"]),
					ne(osCollaborationProposals.baseRevisionId, currentId),
				),
			)
			.orderBy(
				asc(osCollaborationProposals.status),
				asc(osCollaborationProposals.decidedAt),
				asc(osCollaborationProposals.id),
			);
		let refresh = false;
		for (const proposal of waiting) {
			const draft = OsAppDraftContentSchema.safeParse(
				JSON.parse(proposal.content),
			);
			if (!draft.success) continue;
			const rebased = await rebaseStaleAppProposal(db, proposal, currentId);
			let update: Partial<RebasedAppProposal>;
			if ("reason" in rebased) {
				const paths = rebased.conflictingPaths;
				if (
					!paths ||
					JSON.stringify(paths) === JSON.stringify(draft.data.conflictingPaths)
				)
					continue;
				update = {
					content: JSON.stringify({ ...draft.data, conflictingPaths: paths }),
				};
			} else {
				const content = OsAppDraftContentSchema.parse(
					JSON.parse(rebased.content),
				);
				if (
					proposal.status === "accepted" &&
					proposal.decidedByKind &&
					proposal.decidedById &&
					!Object.values(content.files).some(hasAppConflictMarkers)
				) {
					// Leave the old base in place if the combined source cannot be
					// validated. The approval and original edits remain intact.
					if (hooks.canPublish && !(await hooks.canPublish(content))) continue;
					const merged = await mergeOsCollaborationProposalUnannounced(
						db,
						{
							...scope,
							proposalId: proposal.id,
							expectedSequence: proposal.sequence,
							revisionId: crypto.randomUUID(),
							rationale:
								proposal.summary ??
								`Published automatically after catching up to version ${rebased.baseRevision}, using the existing approval.`,
							evidenceRefs: proposal.decisionEvidenceRefs,
							mergedByKind: proposal.decidedByKind,
							mergedById: proposal.decidedById,
						},
						undefined,
						{ from: proposal, to: rebased },
					);
					if (merged.ok) await hooks.onPublished?.(merged.proposal);
					refresh = true;
					break;
				}
				update = rebased;
			}
			const [updated] = await db
				.update(osCollaborationProposals)
				.set({
					...update,
					sequence: proposal.sequence + 1,
					updatedAt: new Date().toISOString(),
				})
				.where(
					and(
						eq(osCollaborationProposals.id, proposal.id),
						eq(osCollaborationProposals.organizationId, scope.organizationId),
						eq(osCollaborationProposals.sequence, proposal.sequence),
						eq(osCollaborationProposals.status, proposal.status),
						eq(
							osCollaborationProposals.baseRevisionId,
							proposal.baseRevisionId,
						),
						eq(osCollaborationProposals.content, proposal.content),
						sql`exists (select 1 from ${osGadgets} where ${gadgetScope}
						and ${osGadgets.currentRevisionId} = ${currentId})`,
					),
				)
				.returning({ id: osCollaborationProposals.id });
			if (!updated) {
				refresh = true;
				break;
			}
		}
		if (!refresh) break;
	}
	await announceOsWorkspaceChange(db, scope.workspaceId, "drafts");
}

export async function mergeOsCollaborationProposal(
	db: DbQueryClient,
	params: OsCollaborationProposalScope & {
		expectedSequence: number;
		revisionId: string;
		rationale: string;
		evidenceRefs: string;
		mergedByKind: OsCollaborationProposalRow["createdByKind"];
		mergedById: string;
		outputBody?: {
			contentSha256: string;
			contentBytes: number;
			bodyR2Key: string;
			content: string;
		};
	},
	commitOutput?: CommitCollaborationOutput,
	catchUpHooks?: AppDraftCatchUpHooks,
): Promise<MergeOsCollaborationProposalResult> {
	const result = await mergeOsCollaborationProposalUnannounced(
		db,
		params,
		commitOutput,
	);
	if (result.ok) {
		const { organizationId, workspaceId, documentType, documentId } =
			result.proposal;
		if (documentType === "gadget") {
			await catchUpOsAppDrafts(
				db,
				{ organizationId, workspaceId, gadgetId: documentId },
				catchUpHooks,
			);
		} else {
			await announceOsWorkspaceChange(db, workspaceId, "proposals");
		}
	}
	return result;
}
