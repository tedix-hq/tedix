import type {
	OsCollaborationDocumentType,
	OsCollaborationProposal,
} from "@tedix/api-contract/schemas/os-collaboration";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Text } from "@/components/kumo/text";
import {
	CanvasProposalCard,
	type ProposalAction,
} from "@/components/canvas-proposal-card";
import { LoadingArea } from "@/components/loading-area";
import { osApi } from "@/lib/api";
import { canonicalJsonText } from "@/lib/diff/canonical-json";
import { errorMessage } from "@/lib/orpc-error";
import { canvasGadgetDetailQueryOptions } from "@/lib/query-options/workspace-apps";
import {
	collaborationProposalsQueryOptions,
	outputDetailQueryOptions,
} from "@/lib/query-options/workspaces";
import {
	useWorkspaceEventStreamOpen,
	workspacePollMs,
} from "@/lib/workspace-event-stream";

const PROPOSAL_LIST_LIMIT = 20;

export type CanvasProposalsProps = {
	workspaceId: string;
	documentType: OsCollaborationDocumentType;
	documentId: string;
	mergeBlockedReason?: string;
	showHeading?: boolean;
	/** Proposals another view owns, such as a runtime app's drafts. */
	exclude?: (proposal: OsCollaborationProposal) => boolean;
	onMerged: (revision: number, revisionId: string) => void;
};

export function CanvasProposals({
	workspaceId,
	documentType,
	documentId,
	mergeBlockedReason,
	showHeading = true,
	exclude,
	onMerged,
}: CanvasProposalsProps) {
	const queryClient = useQueryClient();
	const streamOpen = useWorkspaceEventStreamOpen();
	const [rationales, setRationales] = useState<Record<string, string>>({});
	const actionInFlight = useRef(false);
	const proposalsInput = {
		workspaceId,
		documentType,
		documentId,
		limit: PROPOSAL_LIST_LIMIT,
	};
	const proposals = useQuery({
		...collaborationProposalsQueryOptions(proposalsInput),
		refetchInterval: (query) =>
			query.state.data?.items.some(
				(proposal) =>
					proposal.status === "open" || proposal.status === "accepted",
			)
				? workspacePollMs(streamOpen, 1_000)
				: false,
	});

	// The diff's left-hand side. Both callers already load this document, so
	// these resolve from the same contract-derived cache entry rather than
	// costing a second request.
	const isGadget = documentType === "gadget";
	const gadget = useQuery({
		...canvasGadgetDetailQueryOptions(workspaceId, documentId),
		enabled: isGadget,
	});
	const output = useQuery({
		...outputDetailQueryOptions(documentId),
		enabled: !isGadget,
	});
	const canonicalRevision = isGadget
		? gadget.data?.currentRevision
		: output.data?.currentRevision;
	const baseText = useMemo(() => {
		if (!canonicalRevision) return null;
		return canonicalJsonText(
			"manifest" in canonicalRevision
				? canonicalRevision.manifest
				: canonicalRevision.content,
		);
	}, [canonicalRevision]);

	const refresh = () =>
		queryClient.invalidateQueries({
			queryKey: collaborationProposalsQueryOptions(proposalsInput).queryKey,
		});
	const finishAction = () => {
		actionInFlight.current = false;
	};

	const decide = useMutation({
		mutationFn: async ({
			proposal,
			decision,
		}: {
			proposal: OsCollaborationProposal;
			decision: "accept" | "reject";
		}) => {
			const rationale = rationales[proposal.id]?.trim();
			if (!rationale) throw new Error("Add a reason for your decision first");
			const input = {
				proposalId: proposal.id,
				expectedSequence: proposal.sequence,
				rationale,
				evidenceRefs: [],
			};
			return decision === "accept"
				? osApi.osWorkspaces.collaboration.accept(input)
				: osApi.osWorkspaces.collaboration.reject(input);
		},
		onSuccess: refresh,
		onSettled: finishAction,
	});

	const merge = useMutation({
		mutationFn: (proposal: OsCollaborationProposal) => {
			if (mergeBlockedReason) throw new Error(mergeBlockedReason);
			const rationale = rationales[proposal.id]?.trim();
			if (!rationale)
				throw new Error("Add a reason for applying this change first");
			return osApi.osWorkspaces.collaboration.merge({
				proposalId: proposal.id,
				expectedSequence: proposal.sequence,
				rationale,
				evidenceRefs: [],
			});
		},
		onSuccess: ({ revision }) => {
			onMerged(revision.revision, revision.id);
			void refresh();
		},
		onSettled: finishAction,
	});

	const actionPending = decide.isPending || merge.isPending;
	const runAction = (
		proposal: OsCollaborationProposal,
		action: ProposalAction,
	) => {
		if (actionInFlight.current || actionPending) return;
		actionInFlight.current = true;
		if (action === "merge") {
			decide.reset();
			merge.mutate(proposal);
		} else {
			merge.reset();
			decide.mutate({ proposal, decision: action });
		}
	};

	if (proposals.isError) {
		return (
			<LoadError
				title="Could not load suggested changes"
				error={proposals.error}
				onRetry={() => {
					void proposals.refetch();
				}}
				retrying={proposals.isFetching}
			/>
		);
	}
	const items = exclude
		? (proposals.data?.items.filter((proposal) => !exclude(proposal)) ?? [])
		: (proposals.data?.items ?? []);
	if (items.length === 0) {
		if (showHeading) return null;
		if (proposals.isPending)
			return (
				<LoadingArea
					className="h-16"
					size="base"
					label="Loading suggested changes"
				/>
			);
		return (
			<Text as="p" role="body" tone="secondary" className="m-0">
				No suggested changes to review.
			</Text>
		);
	}

	return (
		<section className="grid gap-2" aria-label="Suggested changes">
			{showHeading && (
				<Text as="h3" role="body" weight="semibold" className="m-0">
					Suggested changes
				</Text>
			)}
			{mergeBlockedReason && (
				<Text as="p" role="label" tone="warning">
					{mergeBlockedReason}
				</Text>
			)}
			{items.map((proposal, index) => (
				<CanvasProposalCard
					key={proposal.id}
					proposal={proposal}
					index={index}
					baseText={baseText}
					baseMoved={
						canonicalRevision != null &&
						canonicalRevision.id !== proposal.baseRevisionId
					}
					rationale={rationales[proposal.id] ?? ""}
					onRationaleChange={(value) =>
						setRationales((current) => ({ ...current, [proposal.id]: value }))
					}
					mergeBlockedReason={mergeBlockedReason}
					actionPending={actionPending}
					decidingAction={
						decide.isPending && decide.variables.proposal.id === proposal.id
							? decide.variables.decision
							: null
					}
					merging={merge.isPending && merge.variables.id === proposal.id}
					onAction={(action) => runAction(proposal, action)}
				/>
			))}
			{(decide.isError || merge.isError) && (
				<Alert variant="destructive">
					<AlertTitle>Could not complete your decision</AlertTitle>
					<AlertDescription>
						{errorMessage(decide.error ?? merge.error, "Try again.")}
					</AlertDescription>
				</Alert>
			)}
		</section>
	);
}
