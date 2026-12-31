import type {
	OsGadget,
	OsGadgetRevision,
} from "@tedix/api-contract/schemas/os-gadgets";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import {
	AppDraftActionError,
	AppDraftActions,
	AppDraftCombineActions,
} from "@/components/app-draft-actions";
import { AppDraftChanges } from "@/components/app-draft-changes";
import { AppDraftEditor } from "@/components/app-draft-editor";
import {
	AppDraftStatus,
	AppDraftWarnings,
} from "@/components/app-draft-status";
import { AppSharedDraftEditor } from "@/components/app-shared-draft-editor";
import { AppRuntimeSandbox } from "@/components/app-runtime-sandbox";
import { isNotFoundError, orpcErrorCode } from "@/lib/orpc-error";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { createAppRuntimeServerCall } from "@/lib/app-runtime-session";
import { osApi, osAppRuntimeCall } from "@/lib/api";
import {
	type AppDraft,
	type AppDraftFileChange,
	appDraftNote,
} from "@/lib/app-runtime-drafts";
import {
	offerWorkspaceChatDraft,
	useWorkspaceChatDraftHost,
} from "@/lib/workspace-chat-draft-handoff";
import { osQueryKeys, osQuery } from "@/lib/os-query-options";

/** The server could not move the draft onto the current version. */
function staleBase(error: unknown): boolean {
	const data = (error as { data?: { reason?: unknown } } | null)?.data;
	return data?.reason === "stale_base";
}

export function AppDraftCard({
	number,
	only,
	workspaceId,
	gadget,
	revision,
	draft,
	changes,
	liveOverlap,
	missingBase,
	overlappingNumbers,
	previewing,
	onPreviewChange,
	mergeBlockedReason,
	onMerged,
}: {
	number: number;
	only: boolean;
	workspaceId: string;
	gadget: OsGadget;
	revision: OsGadgetRevision;
	draft: AppDraft;
	changes: AppDraftFileChange[] | null;
	liveOverlap: readonly string[];
	missingBase: boolean;
	overlappingNumbers: readonly number[];
	previewing: boolean;
	onPreviewChange: (open: boolean) => void;
	mergeBlockedReason?: string;
	onMerged: (revision: number, revisionId: string) => void;
}) {
	const queryClient = useQueryClient();
	const { content } = draft;
	// Keep the approval receipt while the proposals query catches up.
	const [approval, setApproval] = useState<typeof draft.proposal>();
	const proposal =
		draft.proposal.status === "open" &&
		approval?.sequence === draft.proposal.sequence
			? approval
			: draft.proposal;
	const [reason, setReason] = useState("");
	const [editing, setEditing] = useState(false);
	const callServer = useMemo(() => {
		const call = createAppRuntimeServerCall(
			{
				open: () =>
					osApi.osAppRuntime.draft({
						workspaceId,
						gadgetId: gadget.id,
						proposalId: proposal.id,
					}),
				call: osAppRuntimeCall,
			},
			{
				workspaceId,
				gadgetId: gadget.id,
				revisionId: proposal.baseRevisionId,
			},
		);
		return async (...args: Parameters<typeof call>) => {
			try {
				return await call(...args);
			} catch {
				throw new Error(
					"The preview couldn’t reach the app. Click Hide preview, then Preview to try again.",
				);
			}
		};
	}, [
		workspaceId,
		gadget.id,
		proposal.id,
		proposal.sequence,
		proposal.baseRevisionId,
	]);
	const baseMoved = proposal.baseRevisionId !== revision.id;
	const chatShown = useWorkspaceChatDraftHost(workspaceId);
	const [merged, setMerged] = useState<{
		revisionId: string;
		manifest: string;
		files: Record<string, string>;
		conflicts: string[];
	} | null>(null);
	const rebase = useMutation({
		mutationFn: () =>
			osApi.osAppRuntime.mergeDraft({
				workspaceId,
				gadgetId: gadget.id,
				proposalId: proposal.id,
				expectedSequence: proposal.sequence,
			}),
		onSuccess: setMerged,
	});
	const settle = () =>
		Promise.all([
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.collaborationProposals(),
			}),
			queryClient.invalidateQueries({ queryKey: osQueryKeys.gadgets() }),
			queryClient.invalidateQueries({
				queryKey:
					osQuery.osWorkspaces.collaboration.previewBlueprintAppUpdate.key(),
			}),
		]);
	const accept = useMutation({
		retry: false,
		mutationFn: async (_reviewedSequence: number) => {
			if (mergeBlockedReason) throw new Error(mergeBlockedReason);
			const rationale = reason.trim() || appDraftNote(proposal);
			let sequence = proposal.sequence;
			// Approving again rebases an approved draft whose app moved on.
			if (proposal.status === "open" || baseMoved) {
				const accepted = await osApi.osWorkspaces.collaboration.accept({
					proposalId: proposal.id,
					expectedSequence: sequence,
					rationale,
					evidenceRefs: [],
				});
				sequence = accepted.proposal.sequence;
				setApproval(accepted.proposal);
			}
			const input = {
				proposalId: proposal.id,
				expectedSequence: sequence,
				rationale,
				evidenceRefs: [],
			};
			const delays = [250, 500];
			for (const delay of delays) {
				try {
					return await osApi.osWorkspaces.collaboration.merge(input);
				} catch (error) {
					const failure = error as { code?: string; message?: string } | null;
					const transient =
						failure?.code === "SERVICE_UNAVAILABLE" ||
						(!failure?.code &&
							failure?.message?.includes("Database temporarily unavailable"));
					if (!transient) throw error;
					await new Promise((resolve) => setTimeout(resolve, delay));
				}
			}
			return osApi.osWorkspaces.collaboration.merge(input);
		},
		onSuccess: async ({ revision: next }) => {
			await settle();
			onMerged(next.revision, next.id);
		},
		onError: () => {
			void settle();
		},
	});
	const reject = useMutation({
		mutationFn: () =>
			osApi.osWorkspaces.collaboration.reject({
				proposalId: proposal.id,
				expectedSequence: proposal.sequence,
				rationale: reason.trim() || "Discarded from the app's review.",
				evidenceRefs: [],
			}),
		onSuccess: settle,
	});
	const busy =
		accept.isPending || reject.isPending || rebase.isPending || editing;
	const error = reject.error ?? rebase.error ?? accept.error;
	const approved = proposal.status === "accepted";
	const publishLabel = approved ? "Publish now" : "Accept and publish";
	const baseUnavailable = baseMoved && missingBase;
	const publishWasStale =
		accept.variables === draft.proposal.sequence && staleBase(accept.error);
	const needsCombine = liveOverlap.length > 0 || publishWasStale;
	const combineLabel = chatShown
		? "Ask an agent to combine them"
		: "Combine by hand";
	const errorCode = orpcErrorCode(error);
	const needsRefresh =
		(errorCode === "CONFLICT" && !staleBase(error)) ||
		(errorCode === "NOT_FOUND" && !baseUnavailable);
	const retryLabel = reject.isError
		? "Discard"
		: rebase.isError
			? "Combine by hand"
			: publishLabel;
	const errorText = needsRefresh
		? "This change or the app was updated while you were working. Click Refresh changes and review the result before trying again."
		: errorCode === "FORBIDDEN" || errorCode === "UNAUTHORIZED"
			? "You need build access to finish this action. Click Preview to review the change, then ask a workspace builder to take over."
			: `Tedix couldn’t ${reject.isError ? "discard this change" : rebase.isError ? "compare the files" : "finish publishing"}. Click ${retryLabel} to try again.`;
	const title = `Suggested change ${number}`;

	return (
		<Surface
			className="grid min-w-0 gap-3 rounded-lg p-3"
			data-app-draft={proposal.id}
			aria-label={title}
			role="group"
		>
			<AppDraftStatus
				title={only ? "Suggested change" : title}
				proposal={proposal}
				takenOver={content.takenOver}
				baseMoved={baseMoved}
				needsCombine={needsCombine}
			/>
			{proposal.summary && (
				<Text as="p" role="body" className="m-0">
					{proposal.summary}
				</Text>
			)}
			{editing && (
				<AppSharedDraftEditor
					workspaceId={workspaceId}
					gadgetId={gadget.id}
					proposal={proposal}
					content={content}
					onClose={() => setEditing(false)}
				/>
			)}
			<AppDraftWarnings
				overlappingNumbers={overlappingNumbers}
				baseMoved={baseMoved}
				needsCombine={needsCombine}
				baseUnavailable={baseUnavailable}
				baseRevision={proposal.baseRevision}
				currentRevision={revision.revision}
				liveOverlap={liveOverlap}
				publishLabel={publishLabel}
				combineLabel={combineLabel}
			/>
			{(baseMoved || needsCombine) && !baseUnavailable && (
				<AppDraftCombineActions
					needsCombine={needsCombine}
					disabled={busy || !!mergeBlockedReason}
					comparing={rebase.isPending}
					onAskAgent={
						chatShown
							? () =>
									offerWorkspaceChatDraft(
										workspaceId,
										`Take over suggested change ${number} of the app "${gadget.name}" (change ${proposal.id}, sequence ${proposal.sequence}), combine it with the current version and show me the result to publish.`,
									)
							: undefined
					}
					onCompare={() => {
						reject.reset();
						rebase.mutate();
					}}
				/>
			)}
			{merged && (
				<div className="grid gap-2" aria-label="Merge review">
					<Text
						as="p"
						role="label"
						tone={merged.conflicts.length ? "warning" : "secondary"}
					>
						{merged.conflicts.length
							? `Resolve conflicts in ${merged.conflicts.join(", ")}. Remove markers or delete the file, then save for review.`
							: "Changes combined cleanly. Save the updated draft for review."}
					</Text>
					<AppDraftEditor
						key={`${proposal.sequence}:${merged.revisionId}`}
						manifest={merged.manifest}
						files={merged.files}
						onSave={async (content) => {
							await osApi.osAppRuntime
								.saveDraft({
									workspaceId,
									gadgetId: gadget.id,
									expectedRevisionId: merged.revisionId,
									proposalId: proposal.id,
									expectedSequence: proposal.sequence,
									content,
								})
								.catch((error: unknown) => {
									throw new Error(
										orpcErrorCode(error) === "CONFLICT"
											? "The app or change moved while you were editing. Copy your edits, then click Combine by hand again."
											: "Tedix couldn’t save the combined files. Check your edits and click Save as draft to try again.",
									);
								});
							setMerged(null);
							accept.reset();
							await settle();
						}}
					/>
				</div>
			)}
			<AppDraftChanges
				title={title}
				changes={changes}
				missingBase={missingBase}
				baseRevision={proposal.baseRevision}
			/>
			{previewing && (
				<div className="grid min-w-0 gap-2" data-app-draft-preview>
					<Text as="p" role="label" tone="secondary" className="m-0">
						This is the app with the change applied. Entries saved in the app
						stay safe but are not shown here, and what you enter here is not
						added to them.
					</Text>
					<Surface className="min-w-0 overflow-hidden">
						<AppRuntimeSandbox
							key={`${proposal.id}:${proposal.sequence}`}
							workspaceId={workspaceId}
							gadget={gadget}
							manifest={content.manifest}
							revision={proposal.baseRevision}
							draftScopeId={proposal.id}
							files={content.files}
							callServer={callServer}
							title={`${gadget.name} · ${title}`}
							layout="content"
						/>
					</Surface>
				</div>
			)}
			<AppDraftActions
				title={title}
				busy={busy}
				editing={editing}
				previewing={previewing}
				publishBlocked={!!mergeBlockedReason}
				publishing={accept.isPending}
				discarding={reject.isPending}
				publishLabel={publishLabel}
				reason={reason}
				onReasonChange={setReason}
				onPublish={
					!needsCombine && !baseUnavailable
						? () => {
								reject.reset();
								rebase.reset();
								accept.mutate(draft.proposal.sequence);
							}
						: undefined
				}
				onPreviewChange={onPreviewChange}
				onEdit={
					proposal.status === "open" && !baseMoved && !mergeBlockedReason
						? () => setEditing(true)
						: undefined
				}
				onDiscard={() => {
					if (!publishWasStale) accept.reset();
					rebase.reset();
					reject.mutate();
				}}
			/>
			{error &&
				!staleBase(error) &&
				!(baseUnavailable && isNotFoundError(error)) && (
					<AppDraftActionError
						approvedButUnpublished={approved && error === accept.error}
						message={errorText}
						busy={busy}
						onRefresh={
							needsRefresh
								? async () => {
										await settle();
										accept.reset();
										reject.reset();
										rebase.reset();
									}
								: undefined
						}
					/>
				)}
		</Surface>
	);
}
