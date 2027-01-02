import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
	type OsWorkspace,
	OsWorkspaceVisibilitySchema,
} from "@tedix/api-contract/schemas/os-workspaces";
import { useEffect, useRef } from "react";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { FormTextarea } from "@/components/forms/form-textarea";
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
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { Radio } from "@/components/kumo/radio";
import { Text } from "@/components/kumo/text";
import { WorkspaceIconField } from "@/components/workspace-icon-field";
import { WorkspaceChatsField } from "@/components/workspace-chats-field";
import { WorkspaceDefaultTediField } from "@/components/workspace-default-tedi-field";
import { WorkspaceAgentAccessField } from "@/components/workspace-agent-access-field";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

const workspaceSaveFallback = "The workspace could not be saved.";

const workspaceFormSchema = z.object({
	name: z.string().trim().min(1, "Enter a workspace name.").max(120),
	description: z.string().trim().max(2000),
	visibility: OsWorkspaceVisibilitySchema,
});

const defaultVisibility = "org";

/** Create a workspace, or change its name, description and icon. */
export function WorkspaceFormDialog({
	mode,
	open,
	workspace,
	onOpenChange,
	onSaved,
}: {
	mode: "create" | "edit";
	open: boolean;
	workspace?: OsWorkspace;
	onOpenChange: (open: boolean) => void;
	onSaved: (workspace: OsWorkspace) => void;
}) {
	const queryClient = useQueryClient();
	const organization =
		useOsOperationalContext().data?.organization.name ?? "your organization";
	const mutation = useMutation({
		mutationFn: (value: z.output<typeof workspaceFormSchema>) => {
			return mode === "create"
				? osApi.osWorkspaces.workspaces.create({
						name: value.name,
						visibility: value.visibility,
						...(value.description ? { description: value.description } : {}),
					})
				: osApi.osWorkspaces.workspaces.update({
						workspaceId: workspace!.id,
						name: value.name,
						description: value.description || null,
					});
		},
		onSuccess: async ({ workspace: saved }) => {
			await Promise.all([
				// Every input variant of `workspaces.list` — Canvas' own list, the
				// workspace library, the sidebar, and the command palette's shorter
				// slice — in one partial key. A hand-written literal could never
				// reach any of them.
				queryClient.invalidateQueries({ queryKey: osQueryKeys.workspaces() }),
			]);
			onSaved(saved);
			onOpenChange(false);
		},
	});
	const form = useZodForm({
		schema: workspaceFormSchema,
		defaultValues: { name: "", description: "", visibility: defaultVisibility },
		validateOn: "submit",
		onSubmit: async ({ value }) => {
			await mutation.mutateAsync(value);
		},
	});

	const resetMutation = mutation.reset;
	// Fill the form when it opens or switches workspace, never when a refetch
	// (say, after the icon saves) hands over a new copy of the same workspace;
	// that would throw away what the user is typing.
	const latestWorkspace = useRef(workspace);
	latestWorkspace.current = workspace;
	const workspaceId = workspace?.id;
	useEffect(() => {
		if (!open) return;
		// Kept defaults: replacing them made the next render put the blank ones back.
		form.reset(
			{
				name: latestWorkspace.current?.name ?? "",
				description: latestWorkspace.current?.description ?? "",
				visibility: defaultVisibility,
			},
			{ keepDefaultValues: true },
		);
		resetMutation();
	}, [form, resetMutation, open, workspaceId]);

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						event.stopPropagation();
						void form.handleSubmit();
					}}
				>
					<DialogHeader>
						<DialogTitle>
							{mode === "create" ? "Create workspace" : "Edit workspace"}
						</DialogTitle>
						{mode === "create" ? (
							<DialogDescription>
								A workspace keeps related chats, documents and Work together.
							</DialogDescription>
						) : null}
					</DialogHeader>
					<FormField form={form} name="name" label="Name">
						{(field, meta) => (
							<FormInput field={field} {...meta} autoFocus maxLength={120} />
						)}
					</FormField>
					<FormField
						form={form}
						name="description"
						label="Description"
						optional
					>
						{(field, meta) => (
							<FormTextarea
								field={field}
								{...meta}
								maxLength={2000}
								placeholder="What belongs in this workspace?"
							/>
						)}
					</FormField>
					{mode === "create" ? (
						<form.Field name="visibility">
							{(field) => (
								<div className="grid gap-2">
									<Radio.Group<OsWorkspace["visibility"]>
										legend="Who can open this workspace?"
										value={field.state.value}
										onValueChange={field.handleChange}
										disabled={mutation.isPending}
									>
										<Radio.Item
											value="org"
											label={
												<span className="wrap-anywhere">
													Everyone in {organization}
												</span>
											}
										/>
										<Radio.Item value="private" label="Only me" />
									</Radio.Group>
									<Text role="caption" tone="secondary" aria-live="polite">
										{field.state.value === "private"
											? "Only you can open this workspace until you share it."
											: "People in your organization can open this workspace, use its chats, and change its files according to their role."}
									</Text>
								</div>
							)}
						</form.Field>
					) : null}
					{mode === "edit" && workspace ? (
						<>
							<WorkspaceIconField workspace={workspace} />
							<WorkspaceDefaultTediField workspace={workspace} />
							<WorkspaceChatsField workspace={workspace} />
							<WorkspaceAgentAccessField workspace={workspace} />
						</>
					) : null}
					{mutation.isError && (
						<Alert variant="destructive">
							<AlertTitle>Workspace not saved</AlertTitle>
							<AlertDescription>
								{errorMessage(mutation.error, workspaceSaveFallback)}
							</AlertDescription>
						</Alert>
					)}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={() => onOpenChange(false)}
						>
							Cancel
						</Button>
						<form.Subscribe
							selector={(state) => [state.canSubmit, state.isSubmitting]}
						>
							{([canSubmit, isSubmitting]) => (
								<Button
									type="submit"
									disabled={!canSubmit}
									loading={isSubmitting}
								>
									{mode === "create" ? "Create workspace" : "Save changes"}
								</Button>
							)}
						</form.Subscribe>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
