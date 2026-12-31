import { useEffect } from "react";
import type * as z from "zod";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { ModelField, type ModelFieldModel } from "@/components/model-field";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { modelsForSettings } from "@/lib/model-selection";
import { modelSettingsSchema } from "./tedi-settings-validation";

export function ModelSettingsForm({
	value,
	currentLabel,
	models,
	defaultRef,
	gone = false,
	loading = false,
	disabled,
	onSave,
}: {
	value: string;
	currentLabel?: string;
	models: ModelFieldModel[];
	/** What this tedi would use without a model of its own. */
	defaultRef?: string | null;
	/** It ran on the organization's own provider, which can no longer serve it. */
	gone?: boolean;
	/** The models are still being read, so nothing is missing yet. */
	loading?: boolean;
	disabled: boolean;
	onSave: (value: z.output<typeof modelSettingsSchema>) => void;
}) {
	const options = modelsForSettings(models, value);
	// This tedi's own model never gives way to one that uses Tedix credits.
	const missing =
		gone ||
		(!loading &&
			value !== "" &&
			!options.some((option) => option.ref === value));
	const canSave = (ref: string) =>
		// Tedix may offer the same model with its credits: that is a new choice.
		(gone || ref !== value) &&
		options.some(
			(option) => option.ref === ref && option.allowed && option.selectable,
		);
	const form = useZodForm({
		schema: modelSettingsSchema,
		defaultValues: { model: value },
		onSubmit: ({ value: next }) => {
			if (canSave(next.model)) onSave(next);
		},
	});
	useEffect(() => form.reset({ model: value }), [form, value]);
	return (
		<SettingsForm
			onSubmit={(event) => {
				event.preventDefault();
				void form.handleSubmit();
			}}
		>
			{missing && (
				<Alert variant="warning" role="status">
					<AlertTitle>{`${currentLabel ?? value} is not available`}</AlertTitle>
					<AlertDescription>
						This tedi cannot answer until you choose another model. Tedix does
						not switch to one by itself.
					</AlertDescription>
				</Alert>
			)}
			<FormField
				form={form}
				name="model"
				label="Primary model"
				description="What this tedi does its tasks with, also repeating ones. In chat, the model chosen in the message box answers."
			>
				{(field, meta) => (
					<ModelField
						id={meta.id}
						describedBy={meta.descriptionId}
						invalid={meta.invalid && meta.showErrors}
						disabled={disabled || loading}
						models={options}
						defaultRef={defaultRef}
						value={field.state.value}
						missingLabel={
							value ? `${currentLabel ?? value} (not available)` : undefined
						}
						onChange={field.handleChange}
					/>
				)}
			</FormField>
			<form.Subscribe selector={(state) => state.values.model}>
				{(model) => (
					<Button type="submit" disabled={disabled || !canSave(model)}>
						Save model
					</Button>
				)}
			</form.Subscribe>
		</SettingsForm>
	);
}
