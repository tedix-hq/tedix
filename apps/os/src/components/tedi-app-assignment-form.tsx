import { Plus } from "@phosphor-icons/react";
import type * as z from "zod";
import { FormSelect } from "@/components/forms/form-select";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { SelectItem } from "@/components/kumo/select";
import { APP_ACCESS_LABELS } from "./app-tedi-assignment-row";
import { appAssignmentSchema } from "./tedi-settings-validation";

export function AppAssignmentForm({
	apps,
	disabled,
	onSave,
}: {
	apps: Array<{ id: string; name: string }>;
	disabled: boolean;
	onSave: (value: z.output<typeof appAssignmentSchema>) => Promise<boolean>;
}) {
	const form = useZodForm({
		schema: appAssignmentSchema,
		defaultValues: { appId: "", role: "operator" },
		onSubmit: async ({ value }) => {
			if (await onSave(value)) form.reset({ appId: "", role: value.role });
		},
	});
	return (
		<SettingsForm
			className="sm:grid-cols-[1fr_10rem_auto]"
			onSubmit={(event) => {
				event.preventDefault();
				void form.handleSubmit();
			}}
		>
			<FormField form={form} name="appId" label="App to assign">
				{(field, meta) => (
					<FormSelect
						field={field}
						{...meta}
						placeholder="Choose app"
						disabled={disabled}
					>
						{apps.map((app) => (
							<SelectItem key={app.id} value={app.id}>
								{app.name}
							</SelectItem>
						))}
					</FormSelect>
				)}
			</FormField>
			<FormField form={form} name="role" label="What it may do">
				{(field, meta) => (
					<FormSelect
						field={field}
						{...meta}
						disabled={disabled}
						items={APP_ACCESS_LABELS}
					>
						<SelectItem value="operator">
							{APP_ACCESS_LABELS.operator}
						</SelectItem>
						<SelectItem value="observer">
							{APP_ACCESS_LABELS.observer}
						</SelectItem>
					</FormSelect>
				)}
			</FormField>
			<Button
				type="submit"
				disabled={disabled}
				className="self-end"
				icon={<Plus className="size-4" />}
			>
				Assign
			</Button>
		</SettingsForm>
	);
}
