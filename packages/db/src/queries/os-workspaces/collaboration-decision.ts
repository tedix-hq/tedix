import { and, eq, inArray, sql } from "drizzle-orm";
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
	type StaleProposalResult,
} from "./collaboration-app-rebase";
import {
	getOsCollaborationProposal,
	type OsCollaborationProposalScope,
} from "./collaboration";

async function decideOsCollaborationProposalUnannounced(
	db: DbQueryClient,
	params: OsCollaborationProposalScope & {
		expectedSequence: number;
		decision: "accepted" | "rejected";
		rationale: string;
		evidenceRefs: string;
		decidedByKind: OsCollaborationProposalRow["createdByKind"];
		decidedById: string;
	},
): Promise<OsCollaborationProposalRow | StaleProposalResult | undefined> {
	const osCollaborationProposals = coreTable(db, d1OsCollaborationProposals);
	const osGadgets = coreTable(db, d1OsGadgets);
	let acceptance:
		| Pick<
				OsCollaborationProposalRow,
				"content" | "baseRevisionId" | "baseRevision"
		  >
		| undefined;
	let acceptanceFence;
	let reaccept = false;
	if (params.decision === "accepted") {
		const proposal = await getOsCollaborationProposal(db, params);
		// An approved app draft whose publish did not land before the app moved
		// is approved again: that rebases it onto the current revision, or
		// reports stale_base when the same files changed.
		reaccept =
			proposal?.status === "accepted" && proposal.documentType === "gadget";
		if (
			!proposal ||
			(proposal.status !== "open" && !reaccept) ||
			proposal.sequence !== params.expectedSequence
		)
			return undefined;
		if (proposal.documentType === "gadget") {
			const [gadget] = await db
				.select({
					currentRevisionId: osGadgets.currentRevisionId,
					workspaceId: osGadgets.workspaceId,
				})
				.from(osGadgets)
				.where(
					and(
						eq(osGadgets.organizationId, proposal.organizationId),
						eq(osGadgets.id, proposal.documentId),
					),
				)
				.limit(1);
			if (
				!gadget?.currentRevisionId ||
				gadget.workspaceId !== proposal.workspaceId
			)
				return { reason: "stale_base" };
			if (gadget.currentRevisionId !== proposal.baseRevisionId) {
				const rebased = await rebaseStaleAppProposal(
					db,
					proposal,
					gadget.currentRevisionId,
				);
				if ("reason" in rebased) return { reason: rebased.reason };
				acceptance = rebased;
			}
			// Mainline and a concurrent rebase must still match the snapshots read above.
			acceptanceFence = and(
				eq(osCollaborationProposals.baseRevisionId, proposal.baseRevisionId),
				eq(osCollaborationProposals.content, proposal.content),
				sql`exists (select 1 from ${osGadgets} where ${osGadgets.id} = ${proposal.documentId}
					and ${osGadgets.organizationId} = ${proposal.organizationId}
					and ${osGadgets.workspaceId} = ${proposal.workspaceId}
					and ${osGadgets.currentRevisionId} = ${gadget.currentRevisionId})`,
			);
		}
	}
	const allowedStatuses =
		params.decision === "accepted" && !reaccept
			? (["open"] as const)
			: (["open", "accepted"] as const);
	const now = new Date().toISOString();
	const [row] = await db
		.update(osCollaborationProposals)
		.set({
			...acceptance,
			status: params.decision,
			decisionRationale: params.rationale,
			decisionEvidenceRefs: params.evidenceRefs,
			decidedByKind: params.decidedByKind,
			decidedById: params.decidedById,
			decidedAt: now,
			updatedAt: now,
		})
		.where(
			and(
				acceptanceFence,
				eq(osCollaborationProposals.organizationId, params.organizationId),
				eq(osCollaborationProposals.id, params.proposalId),
				// bound-params: allowed-transition guard over the closed status enum
				inArray(osCollaborationProposals.status, [...allowedStatuses]),
				eq(osCollaborationProposals.sequence, params.expectedSequence),
			),
		)
		.returning();
	return row ?? (acceptanceFence ? { reason: "stale_base" } : undefined);
}

export async function decideOsCollaborationProposal(
	db: DbQueryClient,
	params: OsCollaborationProposalScope & {
		expectedSequence: number;
		decision: "accepted" | "rejected";
		rationale: string;
		evidenceRefs: string;
		decidedByKind: OsCollaborationProposalRow["createdByKind"];
		decidedById: string;
	},
): Promise<OsCollaborationProposalRow | StaleProposalResult | undefined> {
	const result = await decideOsCollaborationProposalUnannounced(db, params);
	if (result && "workspaceId" in result) {
		await announceOsWorkspaceChange(
			db,
			result.workspaceId,
			result.documentType === "gadget" ? "drafts" : "proposals",
		);
	}
	return result;
}
