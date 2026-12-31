import { useId } from "react";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { inputKindPhrase, inputLabel } from "@/lib/skill-anatomy-labels";
import {
	type SkillRunField,
	type SkillRunFieldValues,
	skillRunFieldDefault,
} from "@/lib/skill-run-fields";

/** One labeled field per parameter the skill declares. */
export function SkillRunFields({
	fields,
	values,
	errors,
	onChange,
}: {
	fields: SkillRunField[];
	values: SkillRunFieldValues;
	errors: Record<string, string>;
	onChange: (name: string, value: string) => void;
}) {
	const baseId = useId();
	return (
		<div className="grid gap-4" data-skill-run-fields>
			{fields.map((field) => {
				const id = `${baseId}-${field.name}`;
				const error = errors[field.name];
				const value = values[field.name] ?? "";
				const fallback = skillRunFieldDefault(field);
				const kind =
					field.kind === "list" || field.kind === "group"
						? `${inputKindPhrase(field.type)} as JSON`
						: field.description
							? null
							: field.kind === "choice"
								? "One of the choices"
								: inputKindPhrase(field.type);
				const caption = [kind, fallback ? `Default: ${fallback}` : null]
					.filter((part): part is string => part !== null)
					.join(" · ");
				const describedBy = `${id}-hint`;
				return (
					<div key={field.name} className="grid min-w-0 gap-1.5">
						{field.kind === "boolean" ? (
							<Switch
								id={id}
								label={inputLabel(field.name)}
								checked={value === "true"}
								onCheckedChange={(checked) =>
									onChange(field.name, checked ? "true" : "false")
								}
								aria-describedby={describedBy}
							/>
						) : (
							<Label htmlFor={id} showOptional={!field.required}>
								{inputLabel(field.name)}
							</Label>
						)}
						{field.kind === "choice" ? (
							<Select
								value={value}
								onValueChange={(next) => onChange(field.name, String(next))}
							>
								<SelectTrigger
									id={id}
									className="w-full"
									aria-describedby={describedBy}
									aria-invalid={error ? true : undefined}
								>
									<SelectValue placeholder="Select a choice" />
								</SelectTrigger>
								<SelectContent>
									{field.choices.map((choice) => (
										<SelectItem key={choice.label} value={choice.label}>
											{choice.label}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						) : field.kind === "list" ||
						  field.kind === "group" ||
						  field.kind === "text" ? (
							<Textarea
								id={id}
								rows={field.kind === "text" ? 2 : 4}
								value={value}
								onChange={(event) => onChange(field.name, event.target.value)}
								aria-describedby={describedBy}
								aria-invalid={error ? true : undefined}
							/>
						) : field.kind === "boolean" ? null : (
							<Input
								id={id}
								type="number"
								step={field.kind === "integer" ? 1 : "any"}
								value={value}
								onChange={(event) => onChange(field.name, event.target.value)}
								aria-describedby={describedBy}
								aria-invalid={error ? true : undefined}
							/>
						)}
						<Text id={describedBy} as="span" role="label" tone="secondary">
							{[field.description, caption].filter(Boolean).join(" — ")}
						</Text>
						{error ? (
							<Text as="span" role="label" tone="error">
								{error}
							</Text>
						) : null}
					</div>
				);
			})}
		</div>
	);
}
