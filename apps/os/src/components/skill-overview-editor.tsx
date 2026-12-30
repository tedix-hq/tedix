import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import {
	replaceSkillInstructionBody,
	skillInstructionBody,
} from "@tedix/api-contract/utils/skill-frontmatter";
import { skillSlug } from "@tedix/api-contract/utils/skill-slug";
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
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { osApi } from "@/lib/api";
import { errorDetails, errorMessage, isConflictError } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";

export function SkillOverviewEditor({ skill }: { skill: SkillEntry }) {
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const [base, setBase] = useState(skill);
	const [title, setTitle] = useState(skill.title);
	const [instructions, setInstructions] = useState(
		skillInstructionBody(skill.content),
	);
	const [waiver, setWaiver] = useState("");
	const requiresPremortem =
		base.paceLayer === "record" || base.lifecycleState === "crystallized";
	const titleChanged = title.trim() !== base.title;
	const instructionsChanged =
		instructions.trim() !== skillInstructionBody(base.content);
	const needsPremortem = requiresPremortem && instructionsChanged;
	const save = useMutation({
		mutationFn: () => {
			const description = instructions
				.trim()
				.split("\n")[0]!
				.trim()
				.slice(0, 200);
			return osApi.skills.improve({
				id: base.id,
				expectedRevision: base.revision,
				...(titleChanged ? { title: title.trim() } : {}),
				...(instructionsChanged
					? {
							content: replaceSkillInstructionBody(
								base.content,
								instructions,
								description,
							),
							description,
						}
					: {}),
				revisionReasoning:
					"Edited the skill name and instructions on Overview.",
				...(needsPremortem ? { skipPremortemReason: waiver.trim() } : {}),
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
	const canSave =
		!save.isPending &&
		!stale &&
		(titleChanged || instructionsChanged) &&
		title.trim().length > 0 &&
		(!titleChanged || Boolean(skillSlug(title.trim()))) &&
		(!instructionsChanged || Boolean(instructions.trim())) &&
		(!needsPremortem || Boolean(waiver.trim()));

	return (
		<>
			<Button
				variant="secondary"
				onClick={() => {
					setBase(skill);
					setTitle(skill.title);
					setInstructions(skillInstructionBody(skill.content));
					setWaiver("");
					save.reset();
					setOpen(true);
				}}
			>
				Edit
			</Button>
			<Dialog
				open={open}
				onOpenChange={(next) => !save.isPending && setOpen(next)}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Edit skill</DialogTitle>
						<DialogDescription>
							Change the name or instructions. Saving creates a new version and
							keeps the supporting files.
						</DialogDescription>
					</DialogHeader>
					<form
						className="grid gap-4"
						onSubmit={(event) => {
							event.preventDefault();
							if (canSave) save.mutate();
						}}
					>
						<Input
							label="Name"
							value={title}
							onChange={(event) => setTitle(event.target.value)}
							maxLength={150}
							disabled={save.isPending}
							required
						/>
						<Label className="grid gap-1">
							Instructions
							<Textarea
								value={instructions}
								onChange={(event) => setInstructions(event.target.value)}
								rows={8}
								maxLength={20_000}
								disabled={save.isPending}
								required
							/>
						</Label>
						{needsPremortem ? (
							<Label className="grid gap-1">
								Reason for saving without a risk review
								<Textarea
									value={waiver}
									onChange={(event) => setWaiver(event.target.value)}
									disabled={save.isPending}
									required
								/>
							</Label>
						) : null}
						{!save.isPending && (stale || save.error) ? (
							<div role="alert">
								<Text role="body" tone="error">
									{stale
										? "The skill changed while you were editing. Copy your changes and reopen the editor to review the latest version."
										: errorMessage(save.error, "The skill could not be saved.")}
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
								disabled={!canSave}
								loading={save.isPending}
							>
								Save changes
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
		</>
	);
}
