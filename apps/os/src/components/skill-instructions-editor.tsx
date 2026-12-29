import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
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
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { osApi } from "@/lib/api";
import { errorDetails, errorMessage, isConflictError } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";

export function SkillInstructionsEditor({
	skill,
	restoreRevision,
}: {
	skill: SkillEntry;
	restoreRevision?: number;
}) {
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const [base, setBase] = useState(skill);
	const [content, setContent] = useState("");
	const [waiver, setWaiver] = useState("");
	const requiresPremortem =
		base.paceLayer === "record" || base.lifecycleState === "crystallized";
	const save = useMutation({
		mutationFn: () => {
			const target = {
				id: base.id,
				expectedRevision: base.revision,
				...(requiresPremortem ? { skipPremortemReason: waiver.trim() } : {}),
			};
			return restoreRevision === undefined
				? osApi.skills.improve({
						...target,
						content,
						revisionReasoning: "Edited instructions on the skill page.",
					})
				: osApi.skills.restoreSavedVersion({
						...target,
						revision: restoreRevision,
					});
		},
		onSuccess: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() }),
				queryClient.invalidateQueries({
					queryKey: osQueryKeys.skillSchedules(),
				}),
			]);
			setOpen(false);
		},
		onError: (error) => {
			if (isConflictError(error))
				void queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() });
		},
	});
	const stale = base.revision !== skill.revision || isConflictError(save.error);

	return (
		<>
			<Button
				variant={restoreRevision === undefined ? "secondary" : "outline"}
				size={restoreRevision === undefined ? undefined : "sm"}
				onClick={() => {
					setBase(skill);
					setContent(skill.content);
					setWaiver("");
					save.reset();
					setOpen(true);
				}}
			>
				{restoreRevision === undefined ? "Edit instructions" : "Make current"}
			</Button>
			<Dialog
				open={open}
				onOpenChange={(next) => !save.isPending && setOpen(next)}
			>
				<DialogContent size="lg">
					<DialogHeader>
						<DialogTitle>
							{restoreRevision === undefined
								? "Edit instructions"
								: `Restore version ${restoreRevision}`}
						</DialogTitle>
						<DialogDescription>
							{restoreRevision === undefined
								? `Edit SKILL.md from version ${base.revision}. Saving makes a new current version and keeps the supporting files.`
								: `Save the instructions and files from version ${restoreRevision} as a new version. Version ${base.revision} will stay in history.`}
						</DialogDescription>
					</DialogHeader>
					<form
						className="grid gap-4"
						onSubmit={(event) => {
							event.preventDefault();
							save.mutate();
						}}
					>
						{restoreRevision === undefined ? (
							<div className="grid gap-1.5">
								<Label htmlFor="skill-instructions">SKILL.md</Label>
								<Textarea
									id="skill-instructions"
									className="max-h-[45vh] font-mono field-sizing-fixed"
									rows={14}
									value={content}
									onChange={(event) => setContent(event.target.value)}
									disabled={save.isPending}
									required
								/>
							</div>
						) : null}
						{requiresPremortem ? (
							<div className="grid gap-1.5">
								<Label htmlFor="skill-edit-waiver">
									Reason for saving without a risk review
								</Label>
								<Textarea
									id="skill-edit-waiver"
									value={waiver}
									onChange={(event) => setWaiver(event.target.value)}
									disabled={save.isPending}
									required
								/>
							</div>
						) : null}
						{!save.isPending && (stale || save.error) ? (
							<div role="alert">
								<Text role="body" tone="error">
									{stale
										? restoreRevision === undefined
											? "The skill changed while you were editing. Copy your changes and reopen the editor to review the latest version."
											: "The skill changed. Review the latest version before trying again."
										: errorMessage(
												save.error,
												restoreRevision === undefined
													? "Could not save the instructions."
													: "Could not restore the version.",
											)}
								</Text>
								{errorDetails(save.error).map((issue, index) => (
									<Text key={`${index}:${issue}`} role="body" tone="error">
										{issue}
									</Text>
								))}
							</div>
						) : null}
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								disabled={save.isPending}
								onClick={() => setOpen(false)}
							>
								Cancel
							</Button>
							<Button
								type="submit"
								disabled={
									save.isPending ||
									stale ||
									(restoreRevision === undefined &&
										(!content.trim() || content === base.content)) ||
									(requiresPremortem && !waiver.trim())
								}
							>
								{save.isPending
									? "Saving…"
									: restoreRevision === undefined
										? "Save new version"
										: "Restore as new version"}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
		</>
	);
}
