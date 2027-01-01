import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Checkbox } from "@/components/kumo/checkbox";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { OsBlueprintStarterContentSchema } from "@tedix/api-contract/schemas/os-blueprint-starter-content";
import {
	type StarterSelection,
	starterTaskInput,
	WorkspaceBlueprintContent,
} from "./workspace-blueprint-content";

export function WorkspaceBlueprintDialog({
	workspace,
	onOpenChange,
}: {
	workspace: OsWorkspace;
	onOpenChange: (open: boolean) => void;
}) {
	const [name, setName] = useState(workspace.name);
	const [includeContent, setIncludeContent] = useState(false);
	const [selection, setSelection] = useState<StarterSelection>({
		documents: {},
		tasks: {},
	});
	const starterContent = OsBlueprintStarterContentSchema.safeParse({
		documents: Object.values(selection.documents),
		tasks: Object.values(selection.tasks).map(starterTaskInput),
	});
	const canSave =
		Boolean(name.trim()) && (!includeContent || starterContent.success);
	const queryClient = useQueryClient();
	const save = useMutation({
		mutationFn: () =>
			osApi.osWorkspaces.blueprints.saveWorkspace({
				workspaceId: workspace.id,
				name: name.trim(),
				...(includeContent &&
					starterContent.success && { starterContent: starterContent.data }),
			}),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.blueprints() }),
	});
	return (
		<Dialog open onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>
						{save.isSuccess ? "Template saved" : "Save as template"}
					</DialogTitle>
					<DialogDescription>
						{save.isSuccess
							? "Review your draft in Templates before publishing it."
							: "Save the apps and their setup for a new workspace. You can also choose starter documents and tasks. Check app settings for names, dates, or private details before publishing."}
					</DialogDescription>
				</DialogHeader>
				{save.isSuccess ? (
					<DialogFooter>
						<Button variant="outline" onClick={() => onOpenChange(false)}>
							Done
						</Button>
						<Button
							render={<OsRouterLink to="/blueprints" />}
							nativeButton={false}
						>
							Open Templates
						</Button>
					</DialogFooter>
				) : (
					<form
						className="grid gap-4"
						onSubmit={(event) => {
							event.preventDefault();
							if (canSave) save.mutate();
						}}
					>
						<Label className="grid gap-2">
							Template name
							<Input
								aria-label="Template name"
								autoFocus
								value={name}
								maxLength={120}
								required
								onChange={(event) => setName(event.target.value)}
							/>
						</Label>
						<Checkbox
							label="Choose starter documents and tasks"
							checked={includeContent}
							onCheckedChange={(checked) => {
								setIncludeContent(checked);
								setSelection({ documents: {}, tasks: {} });
							}}
						/>
						{includeContent && (
							<WorkspaceBlueprintContent
								workspaceId={workspace.id}
								selection={selection}
								onChange={setSelection}
							/>
						)}
						{includeContent && !starterContent.success && (
							<p className="text-sm" role="status">
								{Object.keys(selection.documents).length +
								Object.keys(selection.tasks).length
									? "Check each title, day (1–365) and link (a web address or /outputs/… path) before saving."
									: "Choose at least one document or task."}
							</p>
						)}
						{save.isError ? (
							<Alert variant="destructive">
								<AlertTitle>Template not saved</AlertTitle>
								<AlertDescription>
									{errorMessage(save.error, "Try saving again.")}
								</AlertDescription>
							</Alert>
						) : null}
						<DialogFooter>
							<Button
								variant="outline"
								type="button"
								onClick={() => onOpenChange(false)}
							>
								Cancel
							</Button>
							<Button
								type="submit"
								loading={save.isPending}
								disabled={!canSave}
							>
								Save template
							</Button>
						</DialogFooter>
					</form>
				)}
			</DialogContent>
		</Dialog>
	);
}
