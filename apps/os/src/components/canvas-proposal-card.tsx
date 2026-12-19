import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import type { OsCollaborationProposal } from "@tedix/api-contract/schemas/os-collaboration";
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
import { Text } from "@/components/kumo/text";
import { ProposalDiff } from "@/components/canvas-proposal-diff";
import { RelativeTime } from "@/components/work-ledger-row";
import { canonicalJsonText } from "@/lib/diff/canonical-json";
import { normalizeD1Timestamp } from "@/lib/time";

const PROPOSER_FALLBACK = {
	user: "a person",
	tedi: "a tedi",
	external_agent: "an agent",
	service: "a service",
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

export type ProposalAction = "accept" | "reject" | "merge";

type ListedProposal = OsCollaborationProposal & {
	createdByName?: string | null;
};

type CanvasProposalCardProps = {
	proposal: ListedProposal;
	index: number;
	/** Canonical text of the document's current revision; null until known. */
	baseText: string | null;
	/** True when the canonical document has moved past the proposal's base. */
	baseMoved: boolean;
	rationale: string;
	onRationaleChange: (value: string) => void;
	mergeBlockedReason?: string;
	actionPending: boolean;
	/** The decision in flight for this proposal, if any. */
	decidingAction: "accept" | "reject" | null;
	merging: boolean;
	onAction: (action: ProposalAction) => void;
};

export function CanvasProposalCard({
	proposal,
	index,
	baseText,
	baseMoved,
	rationale,
	onRationaleChange,
	mergeBlockedReason,
	actionPending,
	decidingAction,
	merging,
	onAction,
}: CanvasProposalCardProps) {
	return (
		<Card>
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
							<CopyableId value={proposal.createdById} label="proposer ID" />
						</>
					)}
					{" · "}
					<RelativeTime at={normalizeD1Timestamp(proposal.createdAt)} />
				</Text>
				<Text as="p" role="label" tone="secondary" className="m-0">
					{(proposal.status === "open" || proposal.status === "accepted") &&
						baseMoved && (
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
						baseMoved={baseMoved}
						baseText={baseText}
						previewTextValue={canonicalJsonText(proposal.content)}
					/>
				)}
				{(proposal.status === "open" || proposal.status === "accepted") && (
					<>
						<Input
							aria-label={`Reason for change ${index + 1}`}
							placeholder="Reason for your decision"
							value={rationale}
							onChange={(event) => onRationaleChange(event.target.value)}
							maxLength={4000}
						/>
						<Text as="p" role="label" tone="secondary" className="m-0">
							Add a reason. It will be saved with your decision. Approval does
							not apply the change.
						</Text>
						<div className="flex flex-wrap gap-2">
							{proposal.status === "open" && (
								<Button
									size="sm"
									disabled={actionPending || !rationale.trim()}
									loading={decidingAction === "accept"}
									onClick={() => onAction("accept")}
								>
									Approve change
								</Button>
							)}
							<Button
								variant="ghost"
								size="sm"
								disabled={actionPending || !rationale.trim()}
								loading={decidingAction === "reject"}
								onClick={() => onAction("reject")}
							>
								Reject
							</Button>
							{proposal.status === "accepted" && (
								<Button
									size="sm"
									disabled={
										actionPending || !!mergeBlockedReason || !rationale.trim()
									}
									loading={merging}
									onClick={() => onAction("merge")}
								>
									Apply change
								</Button>
							)}
						</div>
					</>
				)}
			</CardContent>
		</Card>
	);
}
