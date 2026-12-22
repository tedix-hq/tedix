import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { Label } from "@/components/kumo/label";
import { useState } from "react";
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
import { osApi } from "@/lib/api";
import { errorDetails, errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { DraftDiff } from "./workspace-skill-draft-diff";
import { WorkspaceSkillDraftReviewBody } from "./workspace-skill-draft-review";

export { WorkspaceSkillDraftReview } from "./workspace-skill-draft-review";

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
						<Label className="grid gap-1">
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
							<Label className="grid gap-1">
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
						<Label className="grid gap-1">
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
