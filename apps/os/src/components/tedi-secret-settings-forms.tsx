import { Copy, Key } from "@phosphor-icons/react";
import { useState } from "react";
import type * as z from "zod";
import { Text } from "@/components/kumo/text";
import { FormSelect } from "@/components/forms/form-select";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { SensitiveInput } from "@/components/kumo/sensitive-input";
import {
	SECRET_PRESETS,
	secretSettingsSchema,
} from "./tedi-settings-validation";

export function SecretSettingsForm({
	disabled,
	onSave,
}: {
	disabled: boolean;
	onSave: (value: z.output<typeof secretSettingsSchema>) => Promise<boolean>;
}) {
	const form = useZodForm({
		schema: secretSettingsSchema,
		defaultValues: { name: SECRET_PRESETS[0], value: "" },
		onSubmit: async ({ value }) => {
			if (await onSave(value)) form.reset({ name: value.name, value: "" });
		},
	});
	return (
		<SettingsForm
			className="sm:grid-cols-[minmax(12rem,1fr)_2fr_auto]"
			onSubmit={(event) => {
				event.preventDefault();
				void form.handleSubmit();
			}}
		>
			<FormField form={form} name="name" label="Secret name">
				{(field, meta) => (
					<FormSelect field={field} {...meta} disabled={disabled}>
						{SECRET_PRESETS.map((name) => (
							<SelectItem key={name} value={name}>
								{name}
							</SelectItem>
						))}
					</FormSelect>
				)}
			</FormField>
			<FormField form={form} name="value" label="Secret value">
				{(field, meta) => (
					<SensitiveInput
						id={meta.id}
						aria-labelledby={`${meta.id}-label`}
						aria-invalid={meta.invalid || undefined}
						aria-describedby={meta.descriptionId}
						aria-errormessage={meta.errorId}
						value={field.state.value}
						disabled={disabled}
						onValueChange={field.handleChange}
					/>
				)}
			</FormField>
			<Button
				type="submit"
				disabled={disabled}
				className="self-end"
				icon={<Key className="size-4" />}
			>
				Save
			</Button>
		</SettingsForm>
	);
}

export function CopySecretForm({
	tedis,
	sourceTediId,
	sourceSecretNames,
	disabled,
	onSourceChange,
	onCopy,
}: {
	tedis: Array<{ id: string; name: string }>;
	sourceTediId: string;
	sourceSecretNames: string[];
	disabled: boolean;
	onSourceChange: (tediId: string) => void;
	onCopy: (value: { sourceTediId: string; name: string }) => Promise<boolean>;
}) {
	const [name, setName] = useState("");
	const selectedName = sourceSecretNames.includes(name) ? name : "";
	return (
		<SettingsForm
			className="sm:grid-cols-[1fr_1fr_auto]"
			onSubmit={(event) => {
				event.preventDefault();
				if (sourceTediId && selectedName)
					void onCopy({ sourceTediId, name: selectedName });
			}}
		>
			<div className="grid gap-1.5">
				<Text as="label" role="label" id="copy-secret-source-label">
					Source tedi
				</Text>
				<Select
					value={sourceTediId}
					items={Object.fromEntries(tedis.map((t) => [t.id, t.name]))}
					disabled={disabled}
					onValueChange={(value) => {
						setName("");
						onSourceChange(value ?? "");
					}}
				>
					<SelectTrigger aria-labelledby="copy-secret-source-label">
						<SelectValue placeholder="Select a tedi" />
					</SelectTrigger>
					<SelectContent>
						{tedis.map((tedi) => (
							<SelectItem key={tedi.id} value={tedi.id}>
								{tedi.name}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>
			<div className="grid gap-1.5">
				<Text as="label" role="label" id="copy-secret-name-label">
					Secret name
				</Text>
				<Select
					value={selectedName}
					items={Object.fromEntries(sourceSecretNames.map((n) => [n, n]))}
					disabled={disabled || !sourceTediId}
					onValueChange={(value) => setName(value ?? "")}
				>
					<SelectTrigger aria-labelledby="copy-secret-name-label">
						<SelectValue placeholder="Select a secret" />
					</SelectTrigger>
					<SelectContent>
						{sourceSecretNames.map((n) => (
							<SelectItem key={n} value={n}>
								{n}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>
			<Button
				type="submit"
				disabled={disabled || !sourceTediId || !selectedName}
				className="self-end"
				icon={<Copy className="size-4" />}
			>
				Copy
			</Button>
		</SettingsForm>
	);
}
