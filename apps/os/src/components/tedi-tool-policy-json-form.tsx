import type { ToolPolicy } from "@tedix/api-contract/schemas/tedi-config";
import { useEffect, useMemo } from "react";
import { FormTextarea } from "@/components/forms/form-textarea";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { toolPolicyJsonSchema } from "@/components/tedi-tool-policy-model";

export function ToolPolicyJsonForm({
	policy,
	disabled,
	onSave,
}: {
	policy: ToolPolicy | null | undefined;
	disabled: boolean;
	onSave: (policy: ToolPolicy) => void;
}) {
	const json = useMemo(() => JSON.stringify(policy ?? {}, null, 2), [policy]);
	const form = useZodForm({
		schema: toolPolicyJsonSchema,
		defaultValues: { json },
		validateOn: "blur",
		onSubmit: ({ value }) => onSave(value.json),
	});
	useEffect(() => form.reset({ json }), [form, json]);
	return (
		<SettingsForm
			aria-label="Tool rules as JSON"
			onSubmit={(event) => {
				event.preventDefault();
				void form.handleSubmit();
			}}
		>
			<FormField
				form={form}
				name="json"
				label="Tool rules as JSON"
				description="For developers. Saving here replaces the choices made with the controls."
			>
				{(field, meta) => (
					<FormTextarea
						field={field}
						{...meta}
						rows={8}
						className="font-mono"
						disabled={disabled}
					/>
				)}
			</FormField>
			<Button type="submit" disabled={disabled}>
				Save tool rules
			</Button>
		</SettingsForm>
	);
}
