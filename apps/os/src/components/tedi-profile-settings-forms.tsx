import { useEffect } from "react";
import type * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { FormTextarea } from "@/components/forms/form-textarea";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import {
	identitySettingsSchema,
	repositorySettingsSchema,
} from "./tedi-settings-validation";

export function IdentitySettingsForm({
	values,
	disabled,
	onSave,
}: {
	values: z.input<typeof identitySettingsSchema>;
	disabled: boolean;
	onSave: (value: z.output<typeof identitySettingsSchema>) => void;
}) {
	const form = useZodForm({
		schema: identitySettingsSchema,
		defaultValues: values,
		onSubmit: ({ value }) => onSave(value),
	});
	useEffect(
		() => form.reset(values),
		[
			form,
			values.displayName,
			values.personality,
			values.language,
			values.timezone,
		],
	);
	return (
		<SettingsForm
			onSubmit={(event) => {
				event.preventDefault();
				void form.handleSubmit();
			}}
		>
			<FormField
				form={form}
				name="displayName"
				label="Display name"
				description="Shown throughout Tedix without changing the tedi's stable identity."
			>
				{(field, meta) => <FormInput field={field} {...meta} />}
			</FormField>
			<FormField
				form={form}
				name="personality"
				label="Personality"
				description="Defines working style and tone; what it may do is set separately."
			>
				{(field, meta) => <FormTextarea field={field} {...meta} rows={5} />}
			</FormField>
			<div className="grid gap-4 sm:grid-cols-2">
				<FormField
					form={form}
					name="language"
					label="Language"
					description="Preferred response language."
				>
					{(field, meta) => <FormInput field={field} {...meta} />}
				</FormField>
				<FormField
					form={form}
					name="timezone"
					label="Timezone"
					description="Local-time context for schedules and coordination."
				>
					{(field, meta) => <FormInput field={field} {...meta} />}
				</FormField>
			</div>
			<Button type="submit" disabled={disabled}>
				Save identity
			</Button>
		</SettingsForm>
	);
}

export function RepositorySettingsForm({
	values,
	disabled,
	onSave,
}: {
	values: z.input<typeof repositorySettingsSchema>;
	disabled: boolean;
	onSave: (value: z.output<typeof repositorySettingsSchema>) => void;
}) {
	const form = useZodForm({
		schema: repositorySettingsSchema,
		defaultValues: values,
		onSubmit: ({ value }) => onSave(value),
	});
	useEffect(
		() => form.reset(values),
		[form, values.repoUrl, values.repoBranch],
	);
	return (
		<SettingsForm
			onSubmit={(event) => {
				event.preventDefault();
				void form.handleSubmit();
			}}
		>
			<FormField form={form} name="repoUrl" label="Repository URL" optional>
				{(field, meta) => (
					<FormInput
						field={field}
						{...meta}
						type="url"
						placeholder="https://github.com/acme/repository"
					/>
				)}
			</FormField>
			<FormField form={form} name="repoBranch" label="Repository branch">
				{(field, meta) => <FormInput field={field} {...meta} />}
			</FormField>
			<Button type="submit" disabled={disabled}>
				Save repository
			</Button>
		</SettingsForm>
	);
}
