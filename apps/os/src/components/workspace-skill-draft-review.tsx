import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { CodeBlock } from "@/components/kumo/code";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { SkillWorkflowDraftDialog } from "@/components/skill-draft-dialog";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { skillDetailQueryOptions } from "@/lib/query-options/skills";
import { useCanManageTedis } from "@/lib/tedi-permissions";
import { DraftDiff } from "./workspace-skill-draft-diff";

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

export function WorkspaceSkillDraftReviewBody(target: {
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
