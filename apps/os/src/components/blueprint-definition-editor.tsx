import { Plus, Trash } from "@phosphor-icons/react";
import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import type { OsBlueprintRevision } from "@tedix/api-contract/schemas/os-blueprints";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useForm, useStore } from "@tanstack/react-form";
import type { ReactNode } from "react";
import { useEffect, useMemo } from "react";
import { FormInput } from "@/components/forms/form-input";
import { FormTextarea } from "@/components/forms/form-textarea";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { errorMessage, isConflictError } from "@/lib/orpc-error";
import { FormField } from "@/components/kumo/forms/form-field";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { blueprintDetailQueryOptions } from "@/lib/query-options/workspaces";
import { osQueryKeys } from "@/lib/os-query-options";
import { sentenceCase } from "@/lib/format";
import {
	definitionToDraft,
	draftToDefinition,
	newGadgetDraft,
	RequirementsSummary,
	type DefinitionDraft,
} from "./blueprint-definition-draft";

/** The contract requires a non-empty name and entry on every declared gadget. */
function draftValidationError(draft: DefinitionDraft): string | null {
	for (const [index, gadget] of draft.gadgets.entries()) {
		if (!gadget.name.trim()) return `App ${index + 1} needs a name`;
		if (!gadget.entry.trim()) return `App ${index + 1} needs an entry point`;
	}
	return null;
}

export function EditorLabel({ children }: { children: ReactNode }) {
	return (
		<Text as="span" className="text-kumo-subtle" role="label">
			{children}
		</Text>
	);
}

export function DefinitionEditor({
	blueprintId,
	currentRevision,
}: {
	blueprintId: string;
	currentRevision: OsBlueprintRevision | null;
}) {
	const queryClient = useQueryClient();
	const defaultValues = useMemo(
		() => definitionToDraft(currentRevision?.definition ?? null),
		[currentRevision],
	);
	const form = useForm({
		defaultValues,
		onSubmit: ({ value }) => revise.mutate(draftToDefinition(value)),
	});
	useEffect(() => {
		form.reset(defaultValues);
	}, [defaultValues, form]);
	const draft = useStore(form.store, (state) => state.values);
	const validationError = draftValidationError(draft);

	const revise = useMutation({
		mutationFn: (definition: OsBlueprintDefinition) =>
			osApi.osWorkspaces.blueprints.revise({
				blueprintId,
				definition,
				expectedRevision: currentRevision?.revision ?? 0,
			}),
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: blueprintDetailQueryOptions(blueprintId).queryKey,
			});
			queryClient.invalidateQueries({ queryKey: osQueryKeys.blueprints() });
		},
	});

	const reloadLatest = () => {
		revise.reset();
		queryClient.invalidateQueries({
			queryKey: blueprintDetailQueryOptions(blueprintId).queryKey,
		});
	};

	return (
		<form
			className="grid gap-3"
			onSubmit={(event) => {
				event.preventDefault();
				event.stopPropagation();
				void form.handleSubmit();
			}}
		>
			<EditorLabel>Definition</EditorLabel>
			{draft.gadgets.length === 0 && (
				<Text role="label" tone="secondary" className="m-0">
					No apps declared yet.
				</Text>
			)}
			<form.Field name="gadgets" mode="array">
				{(gadgetsField) =>
					draft.gadgets.length > 0 && (
						<ul className="m-0 grid list-none gap-3 p-0">
							{draft.gadgets.map((gadget, index) => (
								<Surface
									render={<li />}
									key={gadget.id}
									className="grid gap-2 p-3"
								>
									<div className="flex items-center justify-between gap-2">
										<Text as="span" role="label" tone="secondary">
											App {index + 1}
										</Text>
										<Button
											size="icon-sm"
											variant="ghost"
											aria-label={`Remove app ${index + 1}`}
											onClick={() => gadgetsField.removeValue(index)}
										>
											<Trash size={14} />
										</Button>
									</div>
									{(["name", "entry", "capabilities"] as const).map((key) => (
										<FormField
											key={key}
											form={form}
											name={`gadgets[${index}].${key}`}
											label={
												key === "entry" ? "Entry point" : sentenceCase(key)
											}
										>
											{(field, meta) => (
												<FormInput
													field={field}
													{...meta}
													aria-label={`App ${index + 1} ${key}`}
													placeholder={
														key === "entry" ? "gadgets/report.tsx" : undefined
													}
												/>
											)}
										</FormField>
									))}
									<FormField
										form={form}
										name={`gadgets[${index}].notes`}
										label="Notes"
										optional
									>
										{(field, meta) => (
											<FormTextarea
												field={field}
												{...meta}
												aria-label={`App ${index + 1} notes`}
											/>
										)}
									</FormField>
								</Surface>
							))}
						</ul>
					)
				}
			</form.Field>
			<Button
				size="sm"
				variant="outline"
				className="w-fit"
				onClick={() => form.pushFieldValue("gadgets", newGadgetDraft())}
			>
				<Plus size={14} />
				Add app
			</Button>
			<div className="grid gap-1">
				<EditorLabel>Pinned requirements</EditorLabel>
				<RequirementsSummary requirements={draft.requirements} />
			</div>
			<div className="flex flex-wrap items-center gap-2">
				<Button
					size="sm"
					disabled={validationError !== null || revise.isPending}
					type="submit"
				>
					{revise.isPending ? "Saving…" : "Save definition"}
				</Button>
				{validationError && (
					<Text as="span" role="label" tone="secondary">
						{validationError}
					</Text>
				)}
			</div>
			{revise.isError &&
				(isConflictError(revise.error) ? (
					<Alert variant="destructive">
						<AlertTitle>A newer version was saved</AlertTitle>
						<AlertDescription>
							A newer revision was recorded while you were editing — reload the
							latest definition and re-apply your changes.
						</AlertDescription>
						<Button
							size="sm"
							variant="outline"
							className="mt-2 w-fit"
							onClick={reloadLatest}
						>
							Reload latest
						</Button>
					</Alert>
				) : (
					<Alert variant="destructive">
						<AlertTitle>Saving the definition failed</AlertTitle>
						<AlertDescription>
							{errorMessage(
								revise.error,
								"Could not save your template changes.",
							)}
						</AlertDescription>
					</Alert>
				))}
		</form>
	);
}
