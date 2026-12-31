import {
	useWorkspaceEventStreamOpen,
	workspacePollMs,
} from "@/lib/workspace-event-stream";
import { errorMessage } from "@/lib/orpc-error";
import type { StagedAppDraft } from "@tedix/api-contract/schemas/workspace-app-draft";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, lazy, Suspense } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { LoadingArea } from "@/components/loading-area";
import { Text } from "@/components/kumo/text";
import { ChatCard } from "@/components/workspace-chat-card";
import { OpenCreatedApp } from "@/components/workspace-chat-step-detail";
import { osApi } from "@/lib/api";
import {
	appDraftContent,
	appDraftFileChanges,
	appDraftNote,
} from "@/lib/app-runtime-drafts";
import { appRuntimeCodeQueryOptions } from "@/lib/query-options/workspace-apps";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";

const ProposalDiff = lazy(async () => ({
	default: (await import("@/components/canvas-proposal-diff")).ProposalDiff,
}));

/** The transcript keeps the draft's identity; the proposal owns its live decision. */
export function WorkspaceChatAppDraft({
	workspaceId,
	draft,
}: {
	workspaceId: string;
	draft: StagedAppDraft;
}) {
	const cache = useQueryClient();
	const [review, setReview] = useState(false);
	const [confirmDiscard, setConfirmDiscard] = useState(false);
	const streamOpen = useWorkspaceEventStreamOpen();
	const proposalQuery = useQuery({
		...osQuery.osWorkspaces.collaboration.get.queryOptions({
			input: { proposalId: draft.proposalId },
		}),
		// A decision made in the app pane or by someone else reaches the card on
		// the workspace's event stream, and on the next look at the window. Every
		// undecided card in an open chat reads for itself, so the interval used
		// without the stream stays long.
		refetchOnWindowFocus: true,
		refetchInterval: (query) =>
			["merged", "rejected"].includes(query.state.data?.proposal.status ?? "")
				? false
				: workspacePollMs(streamOpen, 30_000),
	});
	const proposal = proposalQuery.data?.proposal;
	useEffect(() => {
		void proposalQuery.refetch();
	}, [draft.sequence, proposalQuery.refetch]);
	const summary = proposal?.summary ?? draft.summary;
	const published = proposal?.status === "merged";
	const discarded = proposal?.status === "rejected";
	const pending = !!proposal && !published && !discarded;
	const changed = proposal?.sequence !== draft.sequence;
	const base = useQuery({
		...appRuntimeCodeQueryOptions(
			workspaceId,
			draft.appId,
			proposal?.baseRevisionId ?? draft.baseRevisionId,
		),
		enabled: review,
	});
	const content = proposal ? appDraftContent(proposal) : null;
	const changes =
		base.data?.code && content
			? appDraftFileChanges(
					{
						manifest: base.data.manifest,
						files: base.data.code.files,
					},
					content,
				)
			: [];
	const decide = useMutation({
		retry: false,
		mutationFn: async (decision: "publish" | "discard") => {
			if (!proposal || changed || !pending)
				throw new Error("Draft changed or is closed");
			if (decision === "publish")
				return osApi.osAppRuntime.acceptEdit({
					workspaceId,
					gadgetId: draft.appId,
					proposalId: draft.proposalId,
					expectedSequence: draft.sequence,
					rationale: summary ?? appDraftNote(proposal),
				});
			return osApi.osWorkspaces.collaboration.reject({
				proposalId: draft.proposalId,
				expectedSequence: draft.sequence,
				rationale: "Discarded from the workspace chat draft card.",
				evidenceRefs: [],
			});
		},
		onSuccess: async () => {
			setConfirmDiscard(false);
			await Promise.all([
				proposalQuery.refetch(),
				cache.invalidateQueries({
					queryKey: osQueryKeys.collaborationProposals(),
				}),
				cache.invalidateQueries({ queryKey: osQueryKeys.gadgets() }),
			]);
		},
	});
	// The app's pane may have read its waiting changes before this one arrived.
	const readWaitingChange = () =>
		cache.invalidateQueries({
			queryKey: osQuery.osWorkspaces.collaboration.list.key({
				type: "query",
				input: { workspaceId, documentId: draft.appId },
			}),
			refetchType: "all",
		});
	const discardError = decide.variables === "discard" ? decide.error : null;
	const cardError = decide.variables === "discard" ? null : decide.error;
	return (
		<ChatCard
			data-app-draft-card={draft.proposalId}
			title={draft.name}
			attention={pending}
			status={
				<Badge variant={published ? "success" : "secondary"}>
					{published
						? `Published · version ${proposal.resultRevision}`
						: discarded
							? "Discarded"
							: "Waiting for you"}
				</Badge>
			}
			meta={summary}
			actions={
				<>
					{pending && (
						<Button
							size="sm"
							disabled={changed || decide.isPending}
							onClick={() => decide.mutate("publish")}
						>
							Accept and publish
						</Button>
					)}
					<OpenCreatedApp
						workspaceId={workspaceId}
						appId={draft.appId}
						name={draft.name}
						readWaitingChange={pending ? readWaitingChange : undefined}
					/>
					{pending && (
						<Button
							size="sm"
							variant="secondary"
							disabled={changed || decide.isPending}
							onClick={() => {
								decide.reset();
								setConfirmDiscard(true);
							}}
						>
							Discard
						</Button>
					)}
					<Button size="sm" variant="ghost" onClick={() => setReview(!review)}>
						{review ? "Hide code changes" : "See code changes"}
					</Button>
					<ConfirmDialog
						open={confirmDiscard}
						onOpenChange={setConfirmDiscard}
						title="Discard this draft?"
						description={`The proposed changes to ${draft.name} are closed for good and will not be published.`}
						confirmLabel="Discard draft"
						pendingLabel="Discarding…"
						destructive
						isPending={decide.isPending}
						error={discardError}
						onConfirm={() => decide.mutate("discard")}
					/>
				</>
			}
		>
			{pending && changed && (
				<Text as="p" role="caption">
					The draft changed outside this chat. Review it in the app before
					publishing.
				</Text>
			)}
			{cardError && (
				<Text as="p" role="caption" tone="error">
					{errorMessage(cardError)}
				</Text>
			)}
			{proposalQuery.isError && (
				<LoadError
					title="The draft couldn't be loaded"
					error={proposalQuery.error}
					onRetry={() => void proposalQuery.refetch()}
					retrying={proposalQuery.isFetching}
				/>
			)}
			{review &&
				changes.map((change) => (
					<div key={change.path}>
						<Text as="p" role="label">
							{change.path}
						</Text>
						<Suspense fallback={<LoadingArea label="Loading the changes" />}>
							<ProposalDiff
								baseText={change.before}
								previewTextValue={change.after}
								baseMoved={false}
							/>
						</Suspense>
					</div>
				))}
			{review && base.isError && (
				<LoadError
					title="The base revision couldn't be loaded"
					error={base.error}
					onRetry={() => void base.refetch()}
					retrying={base.isFetching}
				/>
			)}
		</ChatCard>
	);
}
