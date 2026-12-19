import { FormSelect } from "@/components/forms/form-select";
import { FormField } from "@/components/kumo/forms/form-field";
import { SelectItem } from "@/components/kumo/select";

export function ModeSelect({
	form,
	name,
	label,
	description,
	options,
	disabled,
}: {
	form: Parameters<typeof FormField>[0]["form"];
	name: string;
	label: string;
	description?: string;
	options: ReadonlyArray<readonly [value: string, label: string]>;
	disabled: boolean;
}) {
	const items = options.map(([value, text]) => ({ value, label: text }));
	return (
		<FormField form={form} name={name} label={label} description={description}>
			{(field, meta) => (
				<FormSelect field={field} {...meta} disabled={disabled} items={items}>
					{options.map(([value, text]) => (
						<SelectItem key={value} value={value}>
							{text}
						</SelectItem>
					))}
				</FormSelect>
			)}
		</FormField>
	);
}
