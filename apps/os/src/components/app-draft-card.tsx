import type {
	OsGadget,
	OsGadgetRevision,
} from "@tedix/api-contract/schemas/os-gadgets";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { AppDraftEditor } from "@/components/app-draft-editor";
import { AppSharedDraftEditor } from "@/components/app-shared-draft-editor";
import { AppRuntimeSandbox } from "@/components/app-runtime-sandbox";
import { ProposalDiff } from "@/components/canvas-proposal-diff";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { isNotFoundError, orpcErrorCode } from "@/lib/orpc-error";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Input } from "@/components/kumo/input";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { createAppRuntimeServerCall } from "@/lib/app-runtime-session";
import { osApi, osAppRuntimeCall } from "@/lib/api";
import type { AppDraft, AppDraftFileChange } from "@/lib/app-runtime-drafts";
import { relativeTime } from "@/lib/time";
import {
	offerWorkspaceChatDraft,
	useWorkspaceChatDraftHost,
} from "@/lib/workspace-chat-draft-handoff";
import { osQueryKeys, osQuery } from "@/lib/os-query-options";

/** Where a suggested change came from, as a person would say it. */
const DRAFT_ORIGIN: Record<AppDraft["proposal"]["sourceKind"], string> = {
	user: "Edited in Code",
	chat: "Made in a chat",
	run: "Made by a skill run",
	agent_session: "Made by a coding agent",
};

const CHANGE_LABEL: Record<AppDraftFileChange["kind"], string> = {
	added: "New file",
	changed: "Changed",
	removed: "Removed",
};

const CHANGE_VARIANT: Record<
	AppDraftFileChange["kind"],
	"success" | "secondary" | "error"
> = {
	added: "success",
	changed: "secondary",
	removed: "error",
};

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
	const [noting, setNoting] = useState(false);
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
			const rationale =
				reason.trim() || "Accepted and published from the app's review.";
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
	const made = relativeTime(proposal.updatedAt);

	return (
		<Surface
			className="grid min-w-0 gap-3 rounded-lg p-3"
			data-app-draft={proposal.id}
			aria-label={title}
			role="group"
		>
			<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
				<Text as="h3" role="body" weight="semibold" className="m-0">
					{only ? "Suggested change" : title}
				</Text>
				<Badge
					variant={
						needsCombine
							? "error"
							: proposal.status === "accepted"
								? "info"
								: "secondary"
					}
				>
					{needsCombine
						? approved
							? "Approved · conflicting changes"
							: "Conflicting changes"
						: approved
							? baseMoved
								? "Approved · out of date"
								: "Approved · not published yet"
							: baseMoved
								? "Out of date"
								: "Waiting for you"}
				</Badge>
				<Text as="span" role="label" tone="secondary">
					{content.takenOver
						? `${DRAFT_ORIGIN[content.takenOver.fromSourceKind]} · taken over in a chat`
						: DRAFT_ORIGIN[proposal.sourceKind]}
					{made ? ` · ${made}` : ""}
				</Text>
			</div>
			{editing && (
				<AppSharedDraftEditor
					workspaceId={workspaceId}
					gadgetId={gadget.id}
					proposal={proposal}
					content={content}
					onClose={() => setEditing(false)}
				/>
			)}
			{overlappingNumbers.length > 0 && (
				<Text as="p" role="label" tone="warning" className="m-0">
					{overlappingNumbers
						.map((other) => `Overlaps with change ${other}.`)
						.join(" ")}{" "}
					{!baseMoved &&
						!needsCombine &&
						`Click ${publishLabel} to publish this one first, or review it again after publishing the other change.`}
				</Text>
			)}
			{(baseMoved || needsCombine) && (
				<Text as="p" role="label" tone="warning" className="m-0">
					{baseUnavailable
						? `Version ${proposal.baseRevision}, where this change started, is unavailable. Open Code to make a new change on version ${revision.revision}, or click Discard to remove this one.`
						: needsCombine
							? `${
									liveOverlap.length
										? `This change and versions published since version ${proposal.baseRevision} both edited ${liveOverlap.join(", ")}.`
										: "Tedix couldn’t bring this change up to date automatically."
								} Click ${combineLabel} to prepare it for review.`
							: `The app moved to version ${revision.revision} after this change was suggested. Click ${publishLabel} to check it against that version and publish if the files can be combined.`}
				</Text>
			)}
			{(baseMoved || needsCombine) && !baseUnavailable && (
				<div className="flex flex-wrap items-center gap-2">
					{chatShown && (
						<Button
							size="sm"
							variant={needsCombine ? "default" : "secondary"}
							disabled={busy || !!mergeBlockedReason}
							onClick={() =>
								offerWorkspaceChatDraft(
									workspaceId,
									`Take over suggested change ${number} of the app "${gadget.name}" (change ${proposal.id}, sequence ${proposal.sequence}), combine it with the current version and show me the result to publish.`,
								)
							}
						>
							Ask an agent to combine them
						</Button>
					)}
					<Button
						size="sm"
						variant={needsCombine && !chatShown ? "default" : "secondary"}
						disabled={busy || !!mergeBlockedReason}
						onClick={() => {
							reject.reset();
							rebase.mutate();
						}}
					>
						{rebase.isPending ? "Comparing…" : "Combine by hand"}
					</Button>
				</div>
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
			{!changes ? (
				missingBase ? (
					<Text as="p" role="label" tone="secondary" className="m-0">
						The original version is unavailable for comparison.
					</Text>
				) : (
					<LoadingArea className="h-16" label="Loading what this changes" />
				)
			) : changes.length === 0 ? (
				<Text as="p" role="label" tone="secondary" className="m-0">
					This change matches version {proposal.baseRevision}.
				</Text>
			) : (
				<Collapsible className="type-tedix-control">
					<CollapsibleDefaultTrigger className="group/disclosure">
						{`See what changed · ${changes.length} ${changes.length === 1 ? "file" : "files"}`}
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						<div
							className="grid min-w-0 gap-2 pt-2"
							aria-label={`${title} files`}
						>
							{changes.map((change) => (
								<div
									key={change.path}
									className="grid min-w-0 gap-1"
									data-app-draft-file={change.path}
								>
									<div className="flex min-w-0 flex-wrap items-center gap-2">
										<code
											className="truncate type-tedix-label"
											title={change.path}
										>
											{change.path}
										</code>
										<Badge variant={CHANGE_VARIANT[change.kind]}>
											{CHANGE_LABEL[change.kind]}
										</Badge>
									</div>
									<ProposalDiff
										baseText={change.before}
										previewTextValue={change.after}
										baseMoved={false}
									/>
								</div>
							))}
						</div>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
			{previewing && (
				<div className="grid min-w-0 gap-2" data-app-draft-preview>
					<Text as="p" role="label" tone="secondary" className="m-0">
						This is the app with the change applied. The preview keeps its own
						app storage, so what you save here stays out of the live app.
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
			<div className="flex flex-wrap items-center gap-2">
				{!needsCombine && !baseUnavailable && (
					<Button
						size="sm"
						disabled={busy || !!mergeBlockedReason}
						onClick={() => {
							reject.reset();
							rebase.reset();
							accept.mutate(draft.proposal.sequence);
						}}
					>
						{accept.isPending ? "Publishing…" : publishLabel}
					</Button>
				)}
				<Button
					size="sm"
					variant="secondary"
					aria-pressed={previewing}
					disabled={editing}
					onClick={() => onPreviewChange(!previewing)}
				>
					{previewing ? "Hide preview" : "Preview"}
				</Button>
				{proposal.status === "open" && !baseMoved && !mergeBlockedReason && (
					<Button
						size="sm"
						variant="secondary"
						disabled={busy}
						onClick={() => setEditing(true)}
					>
						Edit
					</Button>
				)}
				<Button
					size="sm"
					variant="ghost"
					disabled={busy}
					onClick={() => {
						if (!publishWasStale) accept.reset();
						rebase.reset();
						reject.mutate();
					}}
				>
					{reject.isPending ? "Discarding…" : "Discard"}
				</Button>
				{!noting && (
					<Button size="sm" variant="ghost" onClick={() => setNoting(true)}>
						Add a note
					</Button>
				)}
			</div>
			{noting && (
				<Input
					aria-label={`Note on your decision about ${title}`}
					placeholder="Why you are publishing or discarding this (optional)"
					value={reason}
					onChange={(event) => setReason(event.target.value)}
					maxLength={4000}
				/>
			)}
			<Text as="p" role="label" tone="secondary" className="m-0">
				Publishing updates the app for everyone in this workspace. Earlier
				versions stay in History.
			</Text>
			{error &&
				!staleBase(error) &&
				!(baseUnavailable && isNotFoundError(error)) && (
					<Alert variant="destructive">
						<AlertTitle>
							{approved && error === accept.error
								? "This change is approved but not published yet"
								: "Could not finish your action"}
						</AlertTitle>
						<AlertDescription>
							{errorText}
							{needsRefresh && (
								<Button
									size="sm"
									variant="secondary"
									disabled={busy}
									onClick={async () => {
										await settle();
										accept.reset();
										reject.reset();
										rebase.reset();
									}}
								>
									Refresh changes
								</Button>
							)}
						</AlertDescription>
					</Alert>
				)}
		</Surface>
	);
}
