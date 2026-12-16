import { useMutation } from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import {
	type DraftSeed,
	SkillWorkflowDraftDialog,
	WORKFLOW_FILE,
} from "@/components/skill-draft-dialog";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { useCanManageTedis } from "@/lib/tedi-permissions";

export function WorkshopDraftActions({
	draft,
	disabled,
	refresh,
}: {
	draft: SkillEntry;
	disabled: boolean;
	refresh: () => Promise<unknown>;
}) {
	const [open, setOpen] = useState(false);
	const [action, setAction] = useState<"revise" | "quarantine">("quarantine");
	const [content, setContent] = useState(draft.content);
	const [workflow, setWorkflow] = useState(draft.files?.[WORKFLOW_FILE] ?? "");
	const [reason, setReason] = useState("");
	const revise = action === "revise";
	const originalWorkflow = draft.files?.[WORKFLOW_FILE];
	const workflowChanged =
		originalWorkflow !== undefined && workflow !== originalWorkflow;
	const changed = content !== draft.content || workflowChanged;
	const save = useMutation({
		mutationFn: () =>
			revise
				? osApi.skills.reviseWorkshop({
						id: draft.id,
						content,
						...(workflowChanged && {
							files: { ...draft.files, [WORKFLOW_FILE]: workflow },
						}),
						revisionReasoning: reason.trim(),
					})
				: osApi.skills.quarantineWorkshop({
						id: draft.id,
						reason: reason.trim(),
					}),
		onSuccess: async () => {
			await refresh();
			setOpen(false);
		},
	});
	const show = (nextAction: typeof action) => {
		save.reset();
		setAction(nextAction);
		setContent(draft.content);
		setWorkflow(originalWorkflow ?? "");
		setReason("");
		setOpen(true);
	};
	return (
		<>
			<Button
				size="sm"
				variant="outline"
				disabled={disabled}
				onClick={() => show("revise")}
			>
				Revise
			</Button>
			<Button
				size="sm"
				variant="outline"
				disabled={disabled}
				onClick={() => show("quarantine")}
			>
				Quarantine
			</Button>
			<Dialog
				open={open}
				onOpenChange={(nextOpen) => {
					if (!save.isPending) setOpen(nextOpen);
				}}
			>
				<DialogContent size={revise ? "xl" : "base"}>
					<DialogHeader>
						<DialogTitle>
							{revise ? "Revise" : "Quarantine"} {draft.title}
						</DialogTitle>
						<DialogDescription>
							{revise
								? "Resubmit the edited draft and test it again before adopting it."
								: "Remove this proposal from the pending list and keep the reason in Earlier drafts."}
						</DialogDescription>
					</DialogHeader>
					<div className="grid max-h-[60vh] gap-3 overflow-y-auto">
						{revise ? (
							<>
								<Label className="grid gap-1">
									Instructions
									<Textarea
										rows={8}
										maxLength={200_000}
										value={content}
										disabled={save.isPending}
										onChange={(event) => setContent(event.target.value)}
									/>
								</Label>
								{originalWorkflow !== undefined ? (
									<Label className="grid gap-1">
										Automation source
										<Textarea
											rows={8}
											maxLength={500_000}
											value={workflow}
											disabled={save.isPending}
											onChange={(event) => setWorkflow(event.target.value)}
										/>
									</Label>
								) : null}
							</>
						) : null}
						<Label className="grid gap-1">
							{revise ? "Revision reason" : "Quarantine reason"}
							<Textarea
								maxLength={2000}
								value={reason}
								disabled={save.isPending}
								onChange={(event) => setReason(event.target.value)}
							/>
						</Label>
						{save.isError ? (
							<Alert variant="warning">
								<AlertDescription>{errorMessage(save.error)}</AlertDescription>
							</Alert>
						) : null}
					</div>
					<DialogFooter>
						<Button
							variant="outline"
							disabled={save.isPending}
							onClick={() => setOpen(false)}
						>
							Cancel
						</Button>
						<Button
							disabled={
								save.isPending ||
								!reason.trim() ||
								(revise &&
									(!changed ||
										!content.trim() ||
										(workflowChanged && !workflow.trim())))
							}
							onClick={() => save.mutate()}
						>
							{revise ? "Resubmit draft" : "Quarantine proposal"}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}

/**
 * Roll back = a draft made from the files an earlier run pinned, then the
 * same test and adopt path. Nothing changes until that draft is adopted.
 */
export function SkillRollbackButton({
	baseline,
	runId,
	revision,
	label,
}: {
	baseline: SkillEntry;
	runId: string;
	revision: number;
	/** A short name for the button where the row already names the revision. */
	label?: string;
}) {
	const canManage = useCanManageTedis();
	const [seed, setSeed] = useState<DraftSeed | null>(null);
	const load = useMutation({
		mutationFn: async () => {
			const pinned = await osApi.skills.getWorkflowRevision({
				runId,
				includeSource: true,
			});
			if (!pinned.workflowSource)
				throw new Error(
					`Run ${runId} did not keep the automation source of revision ${revision}, so it cannot be restored from here.`,
				);
			return pinned;
		},
		onSuccess: (pinned) =>
			setSeed({
				content: pinned.skillDoc ?? baseline.content,
				workflow: pinned.workflowSource ?? "",
				reason: `Roll back to revision ${revision} (files pinned by run ${runId})`,
				origin: `restores revision ${revision}`,
			}),
	});
	if (!canManage || !baseline.files?.[WORKFLOW_FILE]) return null;
	return (
		<>
			<Button
				size="sm"
				variant="outline"
				multiline={!label}
				className={
					label ? undefined : "w-fit max-w-full whitespace-normal text-left"
				}
				disabled={load.isPending}
				onClick={() => load.mutate()}
			>
				{load.isPending
					? "Reading files…"
					: (label ?? `Roll back to revision ${revision}`)}
			</Button>
			{load.isError ? (
				<Text role="label" tone="error" className="m-0">
					{errorMessage(load.error)}
				</Text>
			) : null}
			{seed ? (
				<SkillWorkflowDraftDialog
					baseline={baseline}
					seed={seed}
					close={() => setSeed(null)}
				/>
			) : null}
		</>
	);
}
