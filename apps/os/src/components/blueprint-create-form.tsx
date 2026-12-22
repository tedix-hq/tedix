import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { OsBlueprintWithVisibility } from "@tedix/api-contract/schemas/os-blueprint-gallery";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { FormTextarea } from "@/components/forms/form-textarea";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { Surface } from "@/components/kumo/surface";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { EditorLabel } from "./blueprint-definition-editor";

const createBlueprintSchema = z.object({
	name: z.string().trim().min(1, "Enter a Template name.").max(120),
	description: z.string().trim().max(2_000),
});

export function CreateBlueprintForm({
	onCreated,
	onCancel,
}: {
	onCreated: (blueprint: OsBlueprintWithVisibility) => void;
	onCancel: () => void;
}) {
	const queryClient = useQueryClient();

	const create = useMutation({
		mutationFn: (value: z.output<typeof createBlueprintSchema>) =>
			osApi.osWorkspaces.blueprints.create({
				name: value.name,
				description: value.description || undefined,
			}),
		onSuccess: ({ blueprint }) => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.blueprints() });
			onCreated(blueprint);
		},
	});
	const form = useZodForm({
		schema: createBlueprintSchema,
		defaultValues: { name: "", description: "" },
		validateOn: "submit",
		onSubmit: ({ value }) => {
			create.mutate(value);
		},
	});

	return (
		<Surface
			render={<form />}
			className="grid w-full max-w-2xl min-w-0 gap-4 p-4"
			onSubmit={(event) => {
				event.preventDefault();
				event.stopPropagation();
				void form.handleSubmit();
			}}
		>
			<EditorLabel>New template</EditorLabel>
			<FormField form={form} name="name" label="Name">
				{(field, meta) => (
					<FormInput
						field={field}
						{...meta}
						aria-label="Template name"
						maxLength={120}
					/>
				)}
			</FormField>
			<FormField form={form} name="description" label="Description" optional>
				{(field, meta) => (
					<FormTextarea
						field={field}
						{...meta}
						aria-label="Template description"
						maxLength={2_000}
					/>
				)}
			</FormField>
			<div className="flex flex-wrap items-center justify-end gap-2">
				<Button type="button" variant="outline" onClick={onCancel}>
					Cancel
				</Button>
				<Button disabled={create.isPending} type="submit">
					{create.isPending ? "Creating…" : "Create template"}
				</Button>
			</div>
			{create.isError && (
				<Alert variant="destructive">
					<AlertTitle>Creating the template failed</AlertTitle>
					<AlertDescription>
						{errorMessage(create.error, "Could not create a draft template.")}
					</AlertDescription>
				</Alert>
			)}
		</Surface>
	);
}
