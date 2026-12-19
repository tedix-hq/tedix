import {
	OsAppDraftContentSchema,
	type OsAppDraftContent,
} from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { hasAppConflictMarkers } from "@tedix/api-contract/utils/app-draft-merge";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	type OsCollaborationProposalRow,
	osCollaborationProposals as d1OsCollaborationProposals,
} from "../../schema/os-collaboration-proposals";
import { osGadgets as d1OsGadgets } from "../../schema/os-gadgets";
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
	const gadgets = coreTable(db, d1OsGadgets);
	const proposals = coreTable(db, d1OsCollaborationProposals);
	const gadgetScope = and(
		eq(gadgets.id, scope.gadgetId),
		eq(gadgets.organizationId, scope.organizationId),
		eq(gadgets.workspaceId, scope.workspaceId),
		eq(gadgets.status, "active"),
	);
	for (;;) {
		const [gadget] = await db
			.select({ currentRevisionId: gadgets.currentRevisionId })
			.from(gadgets)
			.where(gadgetScope);
		const currentId = gadget?.currentRevisionId;
		if (!currentId) break;
		const waiting = await db
			.select()
			.from(proposals)
			.where(
				and(
					eq(proposals.organizationId, scope.organizationId),
					eq(proposals.workspaceId, scope.workspaceId),
					eq(proposals.documentType, "gadget"),
					eq(proposals.documentId, scope.gadgetId),
					inArray(proposals.status, ["accepted", "open"]),
					ne(proposals.baseRevisionId, currentId),
				),
			)
			.orderBy(
				asc(proposals.status),
				asc(proposals.decidedAt),
				asc(proposals.id),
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
							rationale: `Published automatically after catching up to version ${rebased.baseRevision}, using the existing approval.`,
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
				.update(proposals)
				.set({
					...update,
					sequence: proposal.sequence + 1,
					updatedAt: new Date().toISOString(),
				})
				.where(
					and(
						eq(proposals.id, proposal.id),
						eq(proposals.organizationId, scope.organizationId),
						eq(proposals.sequence, proposal.sequence),
						eq(proposals.status, proposal.status),
						eq(proposals.baseRevisionId, proposal.baseRevisionId),
						eq(proposals.content, proposal.content),
						sql`exists (select 1 from ${gadgets} where ${gadgetScope}
						and ${gadgets.currentRevisionId} = ${currentId})`,
					),
				)
				.returning({ id: proposals.id });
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
