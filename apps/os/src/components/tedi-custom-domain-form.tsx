import { Plus } from "@phosphor-icons/react";
import type * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { customDomainSchema } from "./custom-domain-schema";

export function CustomDomainForm({
	disabled,
	onSave,
}: {
	disabled: boolean;
	onSave: (value: z.output<typeof customDomainSchema>) => Promise<boolean>;
}) {
	const form = useZodForm({
		schema: customDomainSchema,
		defaultValues: { hostname: "" },
		onSubmit: async ({ value }) => {
			if (await onSave(value)) form.reset({ hostname: "" });
		},
	});
	return (
		<SettingsForm
			className="sm:grid-cols-[1fr_auto]"
			onSubmit={(event) => {
				event.preventDefault();
				void form.handleSubmit();
			}}
		>
			<FormField form={form} name="hostname" label="Custom hostname">
				{(field, meta) => (
					<FormInput
						field={field}
						{...meta}
						placeholder="agent.example.com"
						disabled={disabled}
					/>
				)}
			</FormField>
			<Button
				type="submit"
				disabled={disabled}
				className="self-end"
				icon={<Plus className="size-4" />}
			>
				Add
			</Button>
		</SettingsForm>
	);
}
