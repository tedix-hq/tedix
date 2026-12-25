import type { DbQueryClient } from "../../query-client";
import type { OsWorkspaceScopeParams } from "../os-workspaces/workspaces";
import { getOsCollaborationProposal } from "../os-workspaces/collaboration";
import {
	decideOsCollaborationProposal,
	type CollaborationDecisionParams,
} from "../os-workspaces/collaboration-decision";
import type { CommitCollaborationOutputParams } from "../os-workspaces/collaboration-merge";
import { getWorkspaceOutputIndexRevision } from "../workspace-feed/output-index-read";
import {
	getOsOutputRevision,
	mergeOsOutputProposal,
} from "./os-output-revisions";
import type { TenantStoreDb } from "./tenant-store";

export interface OutputProposalDecisionStore {
	core: DbQueryClient;
	storage: {
		kv: {
			get<T>(key: string): T | undefined;
			put(key: string, value: number): void;
			delete(key: string): boolean;
		};
		sync(): Promise<void>;
	};
}

const rejectionKey = (proposalId: string) =>
	`pending-output-proposal-rejection:${proposalId}`;

/** Both operations run in the workspace's serialized output queue. */
export async function commitAcceptedOutputProposal(
	db: TenantStoreDb,
	scope: OsWorkspaceScopeParams,
	{ core, storage }: OutputProposalDecisionStore,
	params: CommitCollaborationOutputParams,
) {
	const proposal = await getOsCollaborationProposal(core, {
		organizationId: scope.organizationId,
		proposalId: params.proposal.id,
	});
	if (
		proposal?.documentType !== "output" ||
		proposal.workspaceId !== scope.workspaceId ||
		proposal.sequence !== params.proposal.sequence ||
		(proposal.status !== "accepted" && proposal.status !== "merged") ||
		storage.kv.get<number>(rejectionKey(proposal.id)) === proposal.sequence
	)
		return { ok: false, reason: "proposal_conflict" } as const;
	return mergeOsOutputProposal(db, scope, { ...params, proposal });
}

export async function rejectUnappliedOutputProposal(
	db: TenantStoreDb,
	scope: OsWorkspaceScopeParams,
	{ core, storage }: OutputProposalDecisionStore,
	input: Omit<CollaborationDecisionParams, "organizationId" | "decision">,
) {
	const params = { ...input, organizationId: scope.organizationId };
	const proposal = await getOsCollaborationProposal(core, params);
	if (
		proposal?.documentType !== "output" ||
		proposal.workspaceId !== scope.workspaceId ||
		proposal.sequence !== input.expectedSequence
	)
		return undefined;
	const key = rejectionKey(proposal.id);
	if (proposal.status === "rejected") {
		storage.kv.delete(key);
		return proposal;
	}
	if (proposal.status !== "open" && proposal.status !== "accepted")
		return undefined;

	// Apply writes the proposal ID as the revision ID before core gets its
	// receipt. The index also retains that ID if the file moved workspaces.
	const revisionScope = {
		organizationId: scope.organizationId,
		revisionId: proposal.id,
	};
	const revision =
		(await getOsOutputRevision(db, revisionScope)) ??
		(await getWorkspaceOutputIndexRevision(core, revisionScope));
	if (revision?.outputId === proposal.documentId) return undefined;

	// A reset or an ambiguous core error must not let Apply overtake a Reject
	// that may still commit. An identical Reject can finish or read it back.
	storage.kv.put(key, proposal.sequence);
	await storage.sync();
	const result = await decideOsCollaborationProposal(core, {
		...params,
		decision: "rejected",
	});
	storage.kv.delete(key);
	return result && "id" in result ? result : undefined;
}
