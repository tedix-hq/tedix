import { UploadSimple } from "@phosphor-icons/react";
import type { OsBlueprintWithVisibility } from "@tedix/api-contract/schemas/os-blueprint-gallery";
import { OsBlueprintExportSchema } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useStore } from "@tanstack/react-form";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { errorMessage, isConflictError } from "@/lib/orpc-error";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { Input } from "@/components/kumo/input";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import { EditorLabel } from "./blueprint-definition-editor";
import { readBlueprintPackageFile } from "./blueprint-package";

const importBlueprintSchema = z.object({
	file: z.custom<File>((value) => value instanceof File, {
		message: "Choose a portable Template package.",
	}),
	name: z.string().trim().max(120),
});

export function BlueprintImportForm({
	onImported,
	onCancel,
}: {
	onImported: (blueprint: OsBlueprintWithVisibility) => void;
	onCancel: () => void;
}) {
	const queryClient = useQueryClient();

	const importPackage = useMutation({
		mutationFn: async (value: z.output<typeof importBlueprintSchema>) => {
			let submitted: unknown;
			try {
				submitted = JSON.parse(await readBlueprintPackageFile(value.file));
			} catch {
				throw new Error("The selected package is not valid JSON.");
			}
			const parsed = OsBlueprintExportSchema.safeParse(submitted);
			if (!parsed.success) {
				throw new Error(
					"The selected file is not a valid Tedix Template package.",
				);
			}
			return osApi.osWorkspaces.blueprints.import({
				export: parsed.data,
				...(value.name ? { name: value.name } : {}),
			});
		},
		onSuccess: ({ blueprint }) => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.blueprints() });
			onImported(blueprint);
		},
	});
	const form = useZodForm({
		schema: importBlueprintSchema,
		defaultValues: { file: null as unknown as File, name: "" },
		validateOn: "submit",
		onSubmit: ({ value }) => {
			importPackage.mutate(value);
		},
	});
	const file = useStore(form.store, (state) => state.values.file);

	const importError = importPackage.isError
		? isConflictError(importPackage.error)
			? "A Template with that name already exists. Enter a different imported name."
			: errorMessage(
					importPackage.error,
					"Could not import the template package.",
				)
		: null;

	return (
		<Surface
			render={<form />}
			className="grid gap-3 p-4"
			onSubmit={(event) => {
				event.preventDefault();
				event.stopPropagation();
				void form.handleSubmit();
			}}
		>
			<EditorLabel>Import portable package</EditorLabel>
			<Text role="label" tone="secondary" className="m-0">
				Tedix checks the file before saving a private draft. Check the setup to
				see whether its apps and connections are available to your team.
			</Text>
			<FormField form={form} name="file" label="Portable Template package">
				{(field, meta) => (
					<Input
						accept="application/json,.json,.tedix-blueprint.json"
						aria-describedby={meta.errorId ?? meta.descriptionId}
						aria-label="Portable Template package"
						aria-invalid={meta.invalid}
						id={meta.id}
						onBlur={field.handleBlur}
						onChange={(event) => {
							field.handleChange(
								event.currentTarget.files?.[0] ?? (null as unknown as File),
							);
							importPackage.reset();
						}}
						type="file"
					/>
				)}
			</FormField>
			<FormField
				form={form}
				name="name"
				label="Imported Template name"
				optional
			>
				{(field, meta) => (
					<FormInput
						field={field}
						{...meta}
						aria-label="Imported Template name"
						maxLength={120}
						placeholder="Optional name override"
					/>
				)}
			</FormField>
			<div className="flex flex-wrap items-center gap-2">
				<Button
					disabled={!file || importPackage.isPending}
					loading={importPackage.isPending}
					type="submit"
					size="sm"
				>
					<UploadSimple size={14} />
					{importPackage.isPending ? "Importing…" : "Import package"}
				</Button>
				<Button onClick={onCancel} size="sm" variant="ghost">
					Cancel
				</Button>
			</div>
			{importError && (
				<Alert variant="destructive">
					<AlertTitle>Importing the package failed</AlertTitle>
					<AlertDescription>{importError}</AlertDescription>
				</Alert>
			)}
		</Surface>
	);
}
