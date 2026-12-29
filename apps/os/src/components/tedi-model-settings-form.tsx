import { useEffect } from "react";
import type * as z from "zod";
import { FormSelect } from "@/components/forms/form-select";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { SelectItem } from "@/components/kumo/select";
import type { ModelPayer } from "@tedix/api-contract/schemas/model-catalog";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { modelPayerLabel, modelsForSettings } from "@/lib/model-selection";
import { modelSettingsSchema } from "./tedi-settings-validation";

export function ModelSettingsForm({
	value,
	currentLabel,
	models,
	gone = false,
	loading = false,
	disabled,
	onSave,
}: {
	value: string;
	currentLabel?: string;
	models: Array<{
		ref: string;
		label: string;
		allowed: boolean;
		selectable: boolean;
		payer?: ModelPayer;
	}>;
	/** It ran on the organization's own provider, which can no longer serve it. */
	gone?: boolean;
	/** The models are still being read, so nothing is missing yet. */
	loading?: boolean;
	disabled: boolean;
	onSave: (value: z.output<typeof modelSettingsSchema>) => void;
}) {
	const options = modelsForSettings(models, value).map((model) => ({
		...model,
		value: model.ref,
		label: `${model.ref === "cloudflare/auto" ? "Auto" : model.label}${!model.selectable ? " — superseded" : model.allowed ? ` — ${modelPayerLabel(model)}` : " — unavailable"}`,
	}));
	// This tedi's own model never gives way to one that uses Tedix credits.
	const missing =
		gone ||
		(!loading &&
			value !== "" &&
			!options.some((option) => option.value === value));
	if (value && !options.some((option) => option.value === value)) {
		options.unshift({
			ref: value,
			value,
			label: `${currentLabel ?? value} — unavailable`,
			allowed: false,
			selectable: false,
		});
	}
	const canSave = (ref: string) =>
		// Tedix may offer the same model with its credits: that is a new choice.
		(gone || ref !== value) &&
		options.some(
			(option) => option.value === ref && option.allowed && option.selectable,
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
				description="You can see models that are not available right now, but you cannot choose them. An older model stays in use until you replace it."
			>
				{(field, meta) => (
					<FormSelect
						field={field}
						{...meta}
						disabled={disabled}
						placeholder="Choose a model"
						items={options}
					>
						{options.map((model) => (
							<SelectItem
								key={model.ref}
								value={model.ref}
								disabled={!model.allowed || !model.selectable}
							>
								{model.label}
							</SelectItem>
						))}
					</FormSelect>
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
