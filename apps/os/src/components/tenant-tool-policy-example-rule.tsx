import { Checkbox } from "@/components/kumo/checkbox";
import { Text } from "@/components/kumo/text";

type FieldChoice = {
	enabled: boolean;
	required: boolean;
	anyNonBlank: boolean;
};
export type FieldChoices = Record<string, FieldChoice>;
const defaultFieldChoice = {
	enabled: true,
	required: true,
	anyNonBlank: false,
};
const fieldKey = (path: string[]) => JSON.stringify(path);

export function buildExampleRule(
	value: unknown,
	choices: FieldChoices,
	path: string[] = [],
): unknown {
	if (Array.isArray(value)) {
		if (value.length === 0)
			throw new Error(
				"Add an example array item so its allowed fields can be reviewed.",
			);
		const variants = value.map((item, index) =>
			buildExampleRule(item, choices, [...path, `[${index}]`]),
		);
		return {
			type: "array",
			items: variants.length === 1 ? variants[0] : { anyOf: variants },
			minItems: value.length,
			maxItems: value.length,
		};
	}
	if (value && typeof value === "object") {
		const properties: Record<string, unknown> = Object.create(null),
			required: string[] = [];
		for (const [name, child] of Object.entries(value)) {
			const childPath = [...path, name],
				choice = choices[fieldKey(childPath)] ?? defaultFieldChoice;
			if (!choice.enabled) continue;
			properties[name] = buildExampleRule(child, choices, childPath);
			if (choice.required) required.push(name);
		}
		return {
			type: "object",
			properties,
			required,
			additionalProperties: false,
		};
	}
	if (typeof value === "string")
		return (choices[fieldKey(path)] ?? defaultFieldChoice).anyNonBlank
			? { type: "string", nonBlank: true }
			: { type: "string", const: value };
	if (typeof value === "number" || typeof value === "boolean")
		return { type: typeof value, const: value };
	if (value === null) return { type: "null", const: null };
	throw new Error("The example contains an unsupported value.");
}

export function ExampleRuleFields({
	value,
	choices,
	onChange,
	path = [],
}: {
	value: unknown;
	choices: FieldChoices;
	onChange: (next: FieldChoices) => void;
	path?: string[];
}) {
	if (Array.isArray(value))
		return (
			<>
				{value.map((item, index) => (
					<div key={index}>
						<Text as="p" role="label">
							Array item {index + 1} of {value.length}
						</Text>
						<ExampleRuleFields
							value={item}
							choices={choices}
							onChange={onChange}
							path={[...path, `[${index}]`]}
						/>
					</div>
				))}
			</>
		);
	if (!value || typeof value !== "object") return null;
	return (
		<>
			{Object.entries(value).map(([name, child]) => {
				const childPath = [...path, name],
					key = fieldKey(childPath),
					choice = choices[key] ?? defaultFieldChoice;
				const update = (patch: Partial<FieldChoice>) =>
					onChange({ ...choices, [key]: { ...choice, ...patch } });
				return (
					<fieldset key={key}>
						<legend>{childPath.join(".")}</legend>
						<Checkbox
							label="Allow this field"
							checked={choice.enabled}
							onCheckedChange={(checked) => update({ enabled: checked })}
						/>
						{choice.enabled ? (
							<>
								<Checkbox
									label="Required"
									checked={choice.required}
									onCheckedChange={(checked) => update({ required: checked })}
								/>
								{typeof child === "string" ? (
									<Checkbox
										label="Allow any non-blank text"
										checked={choice.anyNonBlank}
										onCheckedChange={(checked) =>
											update({ anyNonBlank: checked })
										}
									/>
								) : null}
								<Text as="p" role="label">
									Example: {JSON.stringify(child)}
								</Text>
								<ExampleRuleFields
									value={child}
									choices={choices}
									onChange={onChange}
									path={childPath}
								/>
							</>
						) : null}
					</fieldset>
				);
			})}
		</>
	);
}
