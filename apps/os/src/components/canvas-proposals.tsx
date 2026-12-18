import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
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
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardAction,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { CodeBlock } from "@/components/kumo/code";
import { InlineCopyText } from "@/components/kumo/clipboard-text";
import { Input } from "@/components/kumo/input";
import { CopyableId } from "@/components/kumo/page-shell";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { canonicalJsonText } from "@/lib/diff/canonical-json";
import {
	type DiffHunk,
	type DiffLine,
	buildUnifiedDiff,
	collapseDiff,
} from "@/lib/diff/diff-model";
import { lineSegments } from "@/lib/diff/diff-segments";
import { errorMessage } from "@/lib/orpc-error";
import { canvasGadgetDetailQueryOptions } from "@/lib/query-options/workspace-apps";
import {
	collaborationProposalsQueryOptions,
	outputDetailQueryOptions,
} from "@/lib/query-options/workspaces";
import { cn } from "@/lib/utils";
import {
	useWorkspaceEventStreamOpen,
	workspacePollMs,
} from "@/lib/workspace-event-stream";
import { LoadingArea } from "@/components/loading-area";
import { RelativeTime } from "@/components/work-ledger-row";
import { normalizeD1Timestamp } from "@/lib/time";

const PROPOSAL_LIST_LIMIT = 20;

const PROPOSER_FALLBACK = {
	user: "a person",
	tedi: "a tedi",
	external_agent: "an agent",
	service: "a service",
};

/** Diff rows rendered before the reviewer asks for the rest. */
const COLLAPSED_DIFF_LINES = 120;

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

/**
 * The raw-payload escape hatch. It is deliberately the SECONDARY view: reviewing
 * an agent-authored change by eyeballing a truncated JSON blob is what the diff
 * above replaces. It stays reachable because a diff cannot show a payload the
 * base revision failed to load, and because "what exactly is being merged" is a
 * legitimate question.
 */
function previewText(proposal: OsCollaborationProposal): string {
	const text = canonicalJsonText(proposal.content);
	return text.length <= 5_000 ? text : `${text.slice(0, 5_000)}\n…`;
}

/** Row tone per line kind. Each carries a change bar as well as a fill, so the
 * three kinds stay apart at the low-contrast end and in a monochrome rendering;
 * the sign column below is the redundant, non-colour cue. */
const DIFF_ROW_TONE: Record<DiffLine["kind"], string> = {
	added: "border-kumo-success border-l-2 bg-kumo-success-tint",
	removed: "border-kumo-danger border-l-2 bg-kumo-danger-tint",
	context: "border-l-2 border-transparent",
};

const DIFF_ROW_SIGN: Record<DiffLine["kind"], string> = {
	added: "+",
	removed: "−",
	context: " ",
};

/** Inline word highlight: an intensified fill plus a shape cue. */
const DIFF_MARK_TONE: Record<DiffLine["kind"], string> = {
	added: "bg-kumo-success/25 underline decoration-2 underline-offset-2",
	removed: "bg-kumo-danger/25 line-through",
	context: "",
};

function DiffRow({ line }: { line: DiffLine }) {
	const segments = lineSegments(line.text, line.slices);
	return (
		<div
			className={cn(
				"flex gap-2 whitespace-pre px-2 py-px",
				DIFF_ROW_TONE[line.kind],
			)}
		>
			<span
				aria-hidden
				className="w-8 shrink-0 select-none text-right text-kumo-subtle"
			>
				{line.originalLine ?? ""}
			</span>
			<span
				aria-hidden
				className="w-8 shrink-0 select-none text-right text-kumo-subtle"
			>
				{line.modifiedLine ?? ""}
			</span>
			<span className="w-3 shrink-0 select-none">
				{DIFF_ROW_SIGN[line.kind]}
			</span>
			{/* Segments are a positional decomposition of one line and carry no
			    other identity, so the index is the key. */}
			<span className="min-w-0 break-all">
				{segments.map((segment, index) =>
					segment.changed ? (
						<mark
							key={index}
							className={cn(
								"bg-transparent text-inherit",
								DIFF_MARK_TONE[line.kind],
							)}
						>
							{segment.text}
						</mark>
					) : (
						<span key={index}>{segment.text}</span>
					),
				)}
			</span>
		</div>
	);
}

function DiffHunkBlock({ hunk }: { hunk: DiffHunk }) {
	return (
		<div>
			<div className="bg-kumo-tint px-2 py-px text-kumo-subtle">
				{`From line ${hunk.originalStart} in the saved version · line ${hunk.modifiedStart} in the suggestion`}
			</div>
			{hunk.lines.map((line, index) => (
				<DiffRow key={`${hunk.key}-${index}`} line={line} />
			))}
		</div>
	);
}

type ProposalDiffProps = {
	/** Canonical text of the revision the proposal is pinned to. */
	baseText: string;
	/** Canonical text of the proposal's preview payload. */
	previewTextValue: string;
	/** True when the canonical document has moved past the proposal's base. */
	baseMoved: boolean;
};

/**
 * The review affordance: what this proposal would change about the canonical
 * document, not what the proposal contains. Both sides are canonicalised JSON
 * (see `canonicalJsonText`), so a reordered object is not reported as an edit.
 */
export function ProposalDiff({
	baseText,
	previewTextValue,
	baseMoved,
}: ProposalDiffProps) {
	const [expanded, setExpanded] = useState(false);
	const model = useMemo(
		() => buildUnifiedDiff(baseText, previewTextValue),
		[baseText, previewTextValue],
	);
	const collapsed = collapseDiff(
		model,
		expanded ? Number.POSITIVE_INFINITY : COLLAPSED_DIFF_LINES,
	);

	if (model.status === "unchanged") {
		return (
			<Surface className="px-3 py-2">
				<Text as="p" role="label" tone="secondary" className="m-0">
					This suggestion matches the saved version. Applying it would not
					change the content.
				</Text>
			</Surface>
		);
	}

	return (
		<div className="grid gap-1">
			<div className="flex flex-wrap items-center gap-2">
				<Badge variant="success">{`${model.additions} ${model.additions === 1 ? "line" : "lines"} added`}</Badge>
				<Badge variant="error">{`${model.deletions} ${model.deletions === 1 ? "line" : "lines"} removed`}</Badge>
				{model.approximate && (
					<Text as="span" role="label" tone="warning">
						This change is large, so the comparison may be approximate.
					</Text>
				)}
			</div>
			{baseMoved && (
				<Text as="p" role="label" tone="warning" className="m-0">
					The saved version has changed since this suggestion was made. The
					comparison shows the latest version. Ask for an updated suggestion
					before applying it.
				</Text>
			)}
			<Collapsible className="type-tedix-control">
				<CollapsibleDefaultTrigger className="group/disclosure">
					Compare changes
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent keepMounted>
					<Surface
						tier="well"
						aria-label="Proposed change"
						className="max-h-80 overflow-auto font-mono type-tedix-caption"
					>
						{collapsed.hunks.map((hunk) => (
							<DiffHunkBlock hunk={hunk} key={hunk.key} />
						))}
					</Surface>
					{collapsed.hiddenLines > 0 && (
						<Button onClick={() => setExpanded(true)} size="sm" variant="ghost">
							{`Show ${collapsed.hiddenLines} more lines`}
						</Button>
					)}
				</CollapsibleDefaultContent>
			</Collapsible>
		</div>
	);
}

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
		action: "accept" | "reject" | "merge",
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
				<Card key={proposal.id}>
					<CardHeader>
						<CardTitle>Suggested change {index + 1}</CardTitle>
						<CardAction>
							<Badge
								variant={proposal.status === "merged" ? "success" : "secondary"}
							>
								{
									{
										open: "Needs you",
										accepted: "Approved · not applied",
										merged: "Applied",
										rejected: "Rejected",
									}[proposal.status]
								}
							</Badge>
						</CardAction>
					</CardHeader>
					<CardContent className="grid gap-2">
						<Text as="p" role="label" tone="secondary" className="m-0">
							Proposed by{" "}
							{proposal.createdByName || (
								<>
									{PROPOSER_FALLBACK[proposal.createdByKind]}{" "}
									<CopyableId
										value={proposal.createdById}
										label="proposer ID"
									/>
								</>
							)}
							{" · "}
							<RelativeTime at={normalizeD1Timestamp(proposal.createdAt)} />
						</Text>
						<Text as="p" role="label" tone="secondary" className="m-0">
							{(proposal.status === "open" || proposal.status === "accepted") &&
								canonicalRevision != null &&
								canonicalRevision.id !== proposal.baseRevisionId && (
									<Text as="span" role="label" tone="warning">
										Stale ·{" "}
									</Text>
								)}
							Based on version {proposal.baseRevision}
							{proposal.resultRevision !== null &&
								` · applied as version ${proposal.resultRevision}`}
						</Text>
						<Collapsible className="text-kumo-subtle type-tedix-control">
							<CollapsibleDefaultTrigger className="group/disclosure">
								Technical details
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent keepMounted>
								<dl className="mt-2 grid gap-1 break-all">
									<dt>Source</dt>
									<dd className="m-0">
										{proposal.sourceKind} · {proposal.sourceId}
									</dd>
									<dt className="sr-only">Suggestion ID</dt>
									<dd className="m-0">
										<InlineCopyText
											value={proposal.id}
											variant="secondary"
											labels={{ copyAction: "Copy suggestion ID" }}
										>
											Copy suggestion ID
										</InlineCopyText>
									</dd>
									<dt>Preview number</dt>
									<dd className="m-0">{proposal.sequence}</dd>
								</dl>
							</CollapsibleDefaultContent>
						</Collapsible>
						{baseText === null ? (
							/*
							 * No canonical base to diff against: a Gadget with no recorded
							 * revision, or a document read that has not resolved yet. The
							 * raw payload is all there is to show, still clamped and
							 * truncated — the copy button is how an operator gets it out.
							 */
							<Collapsible className="type-tedix-control">
								<CollapsibleDefaultTrigger className="group/disclosure">
									View suggested content
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent keepMounted>
									<CodeBlock
										className="max-h-56 overflow-auto"
										code={previewText(proposal)}
										lang="json"
										showCopyButton
									/>
								</CollapsibleDefaultContent>
							</Collapsible>
						) : (
							<ProposalDiff
								baseMoved={
									canonicalRevision != null &&
									canonicalRevision.id !== proposal.baseRevisionId
								}
								baseText={baseText}
								previewTextValue={canonicalJsonText(proposal.content)}
							/>
						)}
						{(proposal.status === "open" || proposal.status === "accepted") && (
							<>
								<Input
									aria-label={`Reason for change ${index + 1}`}
									placeholder="Reason for your decision"
									value={rationales[proposal.id] ?? ""}
									onChange={(event) =>
										setRationales((current) => ({
											...current,
											[proposal.id]: event.target.value,
										}))
									}
									maxLength={4000}
								/>
								<Text as="p" role="label" tone="secondary" className="m-0">
									Add a reason. It will be saved with your decision. Approval
									does not apply the change.
								</Text>
								<div className="flex flex-wrap gap-2">
									{proposal.status === "open" && (
										<Button
											size="sm"
											disabled={
												actionPending || !rationales[proposal.id]?.trim()
											}
											loading={
												decide.isPending &&
												decide.variables.proposal.id === proposal.id &&
												decide.variables.decision === "accept"
											}
											onClick={() => runAction(proposal, "accept")}
										>
											Approve change
										</Button>
									)}
									<Button
										variant="ghost"
										size="sm"
										disabled={actionPending || !rationales[proposal.id]?.trim()}
										loading={
											decide.isPending &&
											decide.variables.proposal.id === proposal.id &&
											decide.variables.decision === "reject"
										}
										onClick={() => runAction(proposal, "reject")}
									>
										Reject
									</Button>
									{proposal.status === "accepted" && (
										<Button
											size="sm"
											disabled={
												actionPending ||
												!!mergeBlockedReason ||
												!rationales[proposal.id]?.trim()
											}
											loading={
												merge.isPending && merge.variables.id === proposal.id
											}
											onClick={() => runAction(proposal, "merge")}
										>
											Apply change
										</Button>
									)}
								</div>
							</>
						)}
					</CardContent>
				</Card>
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
