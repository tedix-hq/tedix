import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { App } from "@tedix/api-contract/schemas/app";
import { toast } from "@/components/kumo/toast";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { FormSelect } from "@/components/forms/form-select";
import { FormTextarea } from "@/components/forms/form-textarea";
import { AppImageUpload } from "@/components/app-image-upload";
import { sentenceCase } from "@/lib/format";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { SettingsSection } from "@/components/kumo/page";
import { SelectItem } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { APPS_MANAGE_DENIED_REASON } from "@/lib/app-permissions";
import { osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";

// =============================================================================
// APP DETAILS FORM
// =============================================================================

const UpdateAppSchema = z.object({
	name: z.string().min(1, "Name is required").max(100),
	slug: z
		.string()
		.min(1, "Enter a short name for the app.")
		.max(100)
		.regex(
			/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/,
			"Use lowercase letters and numbers. You can put hyphens between them.",
		),
	description: z.string().max(500).optional().or(z.literal("")),
	primaryDomain: z.string().optional().or(z.literal("")),
	visibility: z.enum(["public", "private", "disabled"]),
});

function formValues(app: App): z.infer<typeof UpdateAppSchema> {
	return {
		name: app.name,
		slug: app.slug,
		description: app.description ?? "",
		primaryDomain: app.primaryDomain ?? "",
		visibility: (app.visibility ?? "private") as
			| "public"
			| "private"
			| "disabled",
	};
}

export function AppDetailsForm({
	app,
	canManage,
}: {
	app: App;
	canManage: boolean;
}) {
	const queryClient = useQueryClient();

	const updateMutation = useMutation({
		mutationFn: (values: z.infer<typeof UpdateAppSchema>) =>
			osApi.apps.update({
				appId: app.id,
				name: values.name,
				slug: values.slug,
				description: values.description || null,
				primaryDomain: values.primaryDomain || null,
				visibility: values.visibility,
			}),
		onSuccess: (updated) => {
			form.reset(formValues(updated));
			queryClient.invalidateQueries({ queryKey: osQueryKeys.apps() });
			toast.success("App updated");
		},
		onError: (error) => {
			toast.error(errorMessage(error, "The app settings could not be saved."));
		},
	});

	const form = useZodForm({
		schema: UpdateAppSchema,
		defaultValues: formValues(app),
		onSubmit: ({ value }) => {
			updateMutation.mutate(value);
		},
	});

	return (
		<SettingsSection heading="App details">
			{app.appStoreStatus && (
				<Text as="p" role="label" tone="secondary">
					Catalog status{" "}
					<Badge variant="outline">{sentenceCase(app.appStoreStatus)}</Badge>
				</Text>
			)}
			<SettingsForm
				onSubmit={(event) => {
					event.preventDefault();
					event.stopPropagation();
					form.handleSubmit();
				}}
			>
				<div className="grid gap-4 sm:grid-cols-2">
					<FormField form={form} name="name" label="Name">
						{(field, meta) => (
							<FormInput
								field={field}
								id={meta.id}
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
								placeholder="My App"
								disabled={!canManage}
							/>
						)}
					</FormField>

					<FormField form={form} name="slug" label="Short name">
						{(field, meta) => (
							<FormInput
								field={field}
								id={meta.id}
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
								placeholder="my-app"
								disabled={!canManage}
							/>
						)}
					</FormField>
				</div>

				<FormField form={form} name="description" label="Description" optional>
					{(field, meta) => (
						<FormTextarea
							field={field}
							id={meta.id}
							descriptionId={meta.descriptionId}
							errorId={meta.errorId}
							placeholder="What this app does..."
							rows={2}
							disabled={!canManage}
						/>
					)}
				</FormField>

				<div className="grid gap-4 sm:grid-cols-2">
					<FormField
						form={form}
						name="primaryDomain"
						label="Primary domain"
						optional
					>
						{(field, meta) => (
							<FormInput
								field={field}
								id={meta.id}
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
								placeholder="https://example.com"
								disabled={!canManage}
							/>
						)}
					</FormField>

					<FormField form={form} name="visibility" label="Visibility">
						{(field, meta) => (
							<FormSelect
								field={field}
								id={meta.id}
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
								placeholder="Select visibility"
								disabled={!canManage}
							>
								<SelectItem value="public">Public</SelectItem>
								<SelectItem value="private">Private</SelectItem>
								<SelectItem value="disabled">Disabled</SelectItem>
							</FormSelect>
						)}
					</FormField>
				</div>

				<div className="space-y-2">
					<Text as="p" role="body" weight="medium" className="m-0">
						Logo
					</Text>
					<AppImageUpload
						appId={app.id}
						currentImageUrl={app.logoUrl}
						fallbackText={app.name}
						disabled={!canManage}
					/>
				</div>

				<form.Subscribe
					selector={(s) => [s.canSubmit, s.isPristine, s.isSubmitting]}
				>
					{([canSubmit, isPristine, isSubmitting]) => (
						<Button
							type="submit"
							disabled={
								!canManage ||
								!canSubmit ||
								isPristine ||
								updateMutation.isPending
							}
							title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
						>
							{isSubmitting || updateMutation.isPending
								? "Saving..."
								: "Save changes"}
						</Button>
					)}
				</form.Subscribe>
			</SettingsForm>
		</SettingsSection>
	);
}
