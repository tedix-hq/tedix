import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { skillSlug } from "@tedix/api-contract/utils/skill-slug";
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
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Textarea } from "@/components/kumo/textarea";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { writtenSkill } from "@/lib/scheduled-report-skill";

export function NewSkillDialog({
	open,
	close,
}: {
	open: boolean;
	close: () => void;
}) {
	const [title, setTitle] = useState("");
	const [instructions, setInstructions] = useState("");
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const save = useMutation({
		mutationFn: () => osApi.skills.record(writtenSkill(title, instructions)),
		onSuccess: ({ entry }) => {
			void queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() });
			setTitle("");
			setInstructions("");
			close();
			void navigate({ to: "/skills/$skillId", params: { skillId: entry.id } });
		},
	});
	const canSave =
		!save.isPending && !!skillSlug(title) && !!instructions.trim();
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next && !save.isPending) close();
			}}
		>
			<DialogContent showCloseButton={!save.isPending}>
				<DialogHeader>
					<DialogTitle>New skill</DialogTitle>
					<DialogDescription>
						Write reusable instructions and save a draft. Nothing uses a draft.
						Once you turn it on, every tedi in this organization can use it.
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
					/>
					<Label className="grid gap-1">
						Instructions
						<Textarea
							value={instructions}
							onChange={(event) => setInstructions(event.target.value)}
							rows={8}
							maxLength={20_000}
							disabled={save.isPending}
						/>
					</Label>
					{save.isError ? (
						<Alert variant="destructive">
							<AlertDescription>
								{errorMessage(save.error, "The skill could not be saved.")}
							</AlertDescription>
						</Alert>
					) : null}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={close}
							disabled={save.isPending}
						>
							Cancel
						</Button>
						<Button type="submit" disabled={!canSave} loading={save.isPending}>
							Save draft
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
