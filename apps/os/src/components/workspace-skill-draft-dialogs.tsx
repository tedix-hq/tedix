import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { Label } from "@/components/kumo/label";
import { Link } from "@/components/kumo/link";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { CodeBlock } from "@/components/kumo/code";
import { ListSkeleton } from "@/components/list-skeleton";
import { SkillWorkflowDraftDialog } from "@/components/skill-draft-dialog";
import { osApi } from "@/lib/api";
import { errorDetails, errorMessage } from "@/lib/orpc-error";
import { useCanManageTedis } from "@/lib/tedi-permissions";
import { osQuery } from "@/lib/os-query-options";
import { skillDetailQueryOptions } from "@/lib/query-options/skills";
import { DraftDiff } from "./workspace-skill-draft-diff";

export function WorkspaceSkillDraftEditor({
	workspaceId,
	resourceId,
	source,
	close,
}: {
	workspaceId: string;
	resourceId: string;
	source: SkillEntry;
	close: () => void;
}) {
	const [content, setContent] = useState(source.content);
	const [workflow, setWorkflow] = useState(
		source.files?.["scripts/workflow.ts"] ?? "",
	);
	const [reason, setReason] = useState("");
	const [requestId] = useState(() => crypto.randomUUID());
	const queryClient = useQueryClient();
	const propose = useMutation({
		mutationFn: () =>
			osApi.skills.proposeWorkspaceRevision({
				workspaceId,
				resourceId,
				requestId,
				expectedSourceRevision: source.revision,
				content,
				...(source.files?.["scripts/workflow.ts"] !== undefined
					? { files: { ...source.files, "scripts/workflow.ts": workflow } }
					: {}),
				reason,
			}),
		onSuccess: () =>
			queryClient.invalidateQueries({
				queryKey: osQuery.skills.listWorkspaceDraftProposals.key(),
			}),
	});
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) close();
			}}
		>
			<DialogContent size="xl">
				<DialogHeader>
					<DialogTitle>Propose changes to {source.title}</DialogTitle>
					<DialogDescription>
						Based on version {source.revision}. Save a separate draft for owner
						review before use.
					</DialogDescription>
				</DialogHeader>
				{propose.isSuccess ? (
					<div className="grid gap-2">
						<Text>Your draft was saved. It needs owner review before use.</Text>
						<WorkspaceSkillDraftReviewBody
							workspaceId={workspaceId}
							resourceId={resourceId}
							proposalId={propose.data.proposal.id}
						/>
					</div>
				) : (
					<div className="grid max-h-[60vh] gap-3 overflow-y-auto">
						<Label className="grid gap-1 text-sm">
							Instructions
							<Textarea
								aria-label="Draft skill instructions"
								rows={10}
								value={content}
								maxLength={200_000}
								onChange={(event) => setContent(event.target.value)}
							/>
						</Label>
						{source.files?.["scripts/workflow.ts"] !== undefined && (
							<Label className="grid gap-1 text-sm">
								Automation source
								<Textarea
									aria-label="Draft automation source"
									rows={10}
									value={workflow}
									maxLength={500_000}
									onChange={(event) => setWorkflow(event.target.value)}
								/>
							</Label>
						)}
						<Label className="grid gap-1 text-sm">
							Why this change
							<Textarea
								aria-label="Draft change reason"
								rows={2}
								value={reason}
								maxLength={2000}
								onChange={(event) => setReason(event.target.value)}
							/>
						</Label>
						<Collapsible>
							<CollapsibleDefaultTrigger>
								Review changes from version {source.revision}
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent keepMounted>
								<DraftDiff base={source.content} next={content} />
								{source.files?.["scripts/workflow.ts"] !== undefined && (
									<DraftDiff
										base={source.files["scripts/workflow.ts"]}
										next={workflow}
									/>
								)}
							</CollapsibleDefaultContent>
						</Collapsible>
						{propose.isError && (
							<div role="alert" className="grid gap-1">
								<Text role="label" tone="error" className="m-0">
									The draft could not be saved:{" "}
									{errorMessage(propose.error, "Tedix gave no reason.")}
								</Text>
								{errorDetails(propose.error).map((line) => (
									<Text key={line} role="label" tone="error" className="m-0">
										{line}
									</Text>
								))}
							</div>
						)}
					</div>
				)}
				<DialogFooter>
					<Button variant="outline" onClick={close}>
						Close
					</Button>
					{!propose.isSuccess && (
						<Button
							loading={propose.isPending}
							disabled={
								propose.isPending || !content.trim() || reason.trim().length < 8
							}
							onClick={() => propose.mutate()}
						>
							Save draft for review
						</Button>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

export function WorkspaceSkillDraftReview({
	close,
	...target
}: {
	workspaceId: string;
	resourceId: string;
	proposalId: string;
	close: () => void;
}) {
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) close();
			}}
		>
			<DialogContent size="xl">
				<DialogHeader>
					<DialogTitle>Saved draft proposal</DialogTitle>
					<DialogDescription>
						Review material only. It cannot run or change the live skill.
					</DialogDescription>
				</DialogHeader>
				<WorkspaceSkillDraftReviewBody {...target} />
				<DialogFooter>
					<Button onClick={close}>Close</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function WorkspaceSkillDraftReviewBody(target: {
	workspaceId: string;
	resourceId: string;
	proposalId: string;
}) {
	const queryClient = useQueryClient();
	const detail = useQuery({
		...osQuery.skills.getWorkspaceDraftProposal.queryOptions({ input: target }),
		retry: false,
	});
	const withdraw = useMutation({
		mutationFn: () => osApi.skills.withdrawWorkspaceDraftProposal(target),
		onSuccess: () =>
			Promise.all([
				queryClient.invalidateQueries({
					queryKey: osQuery.skills.getWorkspaceDraftProposal.key(),
				}),
				queryClient.invalidateQueries({
					queryKey: osQuery.skills.listWorkspaceDraftProposals.key(),
				}),
			]),
	});
	const proposal = detail.data?.proposal;
	if (detail.isError && !proposal)
		return (
			<LoadError
				title="The saved draft could not be loaded."
				error={detail.error}
				onRetry={detail.refetch}
				retrying={detail.isFetching}
			/>
		);
	if (!proposal) return <ListSkeleton rows={3} rowClassName="h-6" />;
	return (
		<div className="grid max-h-[60vh] gap-3 overflow-y-auto">
			<Text>
				Base version {proposal.sourceRevision} ·{" "}
				{proposal.status === "withdrawn"
					? "Withdrawn; history retained"
					: "Pending owner review"}
			</Text>
			<Text>{proposal.reason}</Text>
			<Text role="label">Receipt: {proposal.id}</Text>
			<DraftDiff base={proposal.baseContent} next={proposal.content} />
			<Collapsible>
				<CollapsibleDefaultTrigger>
					Full proposed instructions
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent keepMounted>
					<CodeBlock code={proposal.content} lang="markdown" />
				</CollapsibleDefaultContent>
			</Collapsible>
			{proposal.files?.["scripts/workflow.ts"] !== undefined && (
				<>
					<Text role="label">Automation changes</Text>
					<DraftDiff
						base={proposal.baseFiles?.["scripts/workflow.ts"] ?? ""}
						next={proposal.files["scripts/workflow.ts"]}
					/>
					<Collapsible>
						<CollapsibleDefaultTrigger>
							Full proposed automation
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent keepMounted>
							<CodeBlock
								code={proposal.files["scripts/workflow.ts"]}
								lang="typescript"
							/>
						</CollapsibleDefaultContent>
					</Collapsible>
				</>
			)}
			{detail.data?.canWithdraw && (
				<Button
					size="sm"
					variant="outline"
					disabled={withdraw.isPending}
					onClick={() => withdraw.mutate()}
				>
					Withdraw my draft
				</Button>
			)}
			{withdraw.isError && (
				<Text role="label" tone="error">
					{errorMessage(withdraw.error)}
				</Text>
			)}
			{proposal.status === "pending" &&
			proposal.files?.["scripts/workflow.ts"] !== undefined ? (
				<WorkspaceDraftTestPath
					skillId={proposal.skillId}
					sourceRevision={proposal.sourceRevision}
					content={proposal.content}
					workflow={proposal.files["scripts/workflow.ts"]}
					reason={proposal.reason}
					proposalId={proposal.id}
				/>
			) : null}
		</div>
	);
}

/**
 * Owners and admins take a saved workspace draft down the same path as any
 * automation change: a testable draft on the skill's Versions page. Members
 * without that permission see nothing here; the owner review stays theirs.
 */
function WorkspaceDraftTestPath({
	skillId,
	sourceRevision,
	content,
	workflow,
	reason,
	proposalId,
}: {
	skillId: string;
	sourceRevision: number;
	content: string;
	workflow: string;
	reason: string;
	proposalId: string;
}) {
	const canManage = useCanManageTedis();
	const queryClient = useQueryClient();
	const [baseline, setBaseline] = useState<SkillEntry | null>(null);
	const load = useMutation({
		mutationFn: async () => {
			const result = await queryClient.fetchQuery({
				...skillDetailQueryOptions(skillId),
				staleTime: 0,
			});
			if (!result.entry)
				throw new Error("The linked skill could not be loaded.");
			if (result.entry.revision !== sourceRevision)
				throw new Error(
					"The linked skill changed. Ask the contributor to submit a draft based on the current version.",
				);
			return result.entry;
		},
		onSuccess: setBaseline,
	});
	if (!canManage) return null;
	return (
		<div className="grid gap-1">
			<Button
				loading={load.isPending}
				size="sm"
				variant="outline"
				disabled={load.isPending}
				onClick={() => load.mutate()}
			>
				Test and adopt this draft
			</Button>
			<Text role="label" tone="secondary" className="m-0">
				Creates a testable draft from this proposal on the skill's Versions
				page. Nothing changes until that draft passes its test and is adopted.
			</Text>
			{load.isError && (
				<Text role="label" tone="error">
					{errorMessage(load.error)}
				</Text>
			)}
			{baseline && (
				<SkillWorkflowDraftDialog
					baseline={baseline}
					seed={{
						content,
						workflow,
						reason: `${reason} (workspace draft ${proposalId})`,
						origin: "from a workspace draft",
					}}
					close={() => setBaseline(null)}
					afterSave={
						<Link href={`/skills/${skillId}/versions`} className="w-fit">
							Open Versions to test and adopt it
						</Link>
					}
				/>
			)}
		</div>
	);
}
