import { useEffect } from "react";
import type * as z from "zod";
import { FormTextarea } from "@/components/forms/form-textarea";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { FormField } from "@/components/kumo/forms/form-field";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { governanceSettingsSchema } from "./tedi-settings-validation";

export function GovernanceSettingsForm({
	values,
	disabled,
	onSave,
}: {
	values: z.input<typeof governanceSettingsSchema>;
	disabled: boolean;
	onSave: (value: z.output<typeof governanceSettingsSchema>) => void;
}) {
	const form = useZodForm({
		schema: governanceSettingsSchema,
		defaultValues: values,
		validateOn: "blur",
		onSubmit: ({ value }) => onSave(value),
	});
	useEffect(
		() => form.reset(values),
		[
			form,
			values.learningPolicyJson,
			values.budgetsJson,
			values.quietHoursJson,
		],
	);
	return (
		<Collapsible>
			<CollapsibleDefaultTrigger>
				Advanced: learning rules, budgets and quiet hours
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent keepMounted>
				<SettingsForm
					onSubmit={(event) => {
						event.preventDefault();
						void form.handleSubmit();
					}}
				>
					{(
						[
							["learningPolicyJson", "Learning rules"],
							["budgetsJson", "Budgets"],
							["quietHoursJson", "Quiet hours"],
						] as const
					).map(([name, label]) => (
						<FormField
							key={name}
							form={form}
							name={name}
							label={label}
							description="For developers, as JSON."
						>
							{(field, meta) => (
								<FormTextarea
									field={field}
									{...meta}
									rows={4}
									aria-label={`${label} as JSON`}
								/>
							)}
						</FormField>
					))}
					<Button type="submit" disabled={disabled}>
						Save rules and limits
					</Button>
				</SettingsForm>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
