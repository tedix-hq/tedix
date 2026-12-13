import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";

export type SkillRunFieldKind =
	| "text"
	| "number"
	| "integer"
	| "boolean"
	| "choice"
	| "list"
	| "group";

export type SkillRunField = {
	name: string;
	kind: SkillRunFieldKind;
	/** The declared JSON Schema type, for the plain-words kind phrase. */
	type: string | null;
	required: boolean;
	description: string | null;
	defaultValue: unknown;
	choices: { label: string; value: unknown }[];
};

/** Field text by input name; booleans are "true", "false", or "" when unset. */
export type SkillRunFieldValues = Record<string, string>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);

function declaredType(schema: Record<string, unknown>): string | null {
	const type = schema["type"];
	if (typeof type === "string") return type;
	if (Array.isArray(type))
		return (
			type.find(
				(entry): entry is string =>
					typeof entry === "string" && entry !== "null",
			) ?? null
		);
	return null;
}

/**
 * One field per parameter the skill declares. Empty when the skill declares
 * none, in which case the run dialog keeps its JSON box.
 */
export function skillRunFields(
	inputSchema: SkillEntry["inputSchema"],
): SkillRunField[] {
	const properties = inputSchema?.["properties"];
	if (!isRecord(properties)) return [];
	const required = new Set(
		Array.isArray(inputSchema?.["required"])
			? (inputSchema["required"] as unknown[]).filter(
					(entry): entry is string => typeof entry === "string",
				)
			: [],
	);
	return Object.entries(properties).map(([name, value]) => {
		const schema = isRecord(value) ? value : {};
		const type = declaredType(schema);
		const choices = Array.isArray(schema["enum"])
			? (schema["enum"] as unknown[])
					.filter((entry) => entry !== null && typeof entry !== "object")
					.map((entry) => ({ label: String(entry), value: entry }))
			: [];
		const kind: SkillRunFieldKind =
			choices.length > 0
				? "choice"
				: type === "boolean"
					? "boolean"
					: type === "number" || type === "integer"
						? type
						: type === "array"
							? "list"
							: type === "object"
								? "group"
								: "text";
		return {
			name,
			kind,
			type,
			required: required.has(name),
			description:
				typeof schema["description"] === "string"
					? (schema["description"] as string)
					: null,
			defaultValue: schema["default"],
			choices,
		};
	});
}

function fieldText(value: unknown): string {
	if (value === undefined || value === null) return "";
	if (typeof value === "string") return value;
	if (typeof value === "object") return JSON.stringify(value, null, 2);
	return String(value);
}

/** Start from the earlier run's parameters when given, else each default. */
export function initialSkillRunFieldValues(
	fields: SkillRunField[],
	params?: Record<string, unknown> | null,
): SkillRunFieldValues {
	return Object.fromEntries(
		fields.map((field) => [
			field.name,
			fieldText(
				params && field.name in params
					? params[field.name]
					: field.defaultValue,
			),
		]),
	);
}

/** The default in the words a person would see in the field. */
export function skillRunFieldDefault(field: SkillRunField): string | null {
	const { defaultValue } = field;
	if (defaultValue === undefined || defaultValue === null) return null;
	if (typeof defaultValue === "boolean") return defaultValue ? "Yes" : "No";
	const text = fieldText(defaultValue);
	return text.length > 0 ? text : null;
}

/**
 * The run parameters the fields describe. Empty optional fields are left out
 * so the skill applies its own default; problems come back by field name.
 */
export function skillRunParams(
	fields: SkillRunField[],
	values: SkillRunFieldValues,
):
	| { ok: true; params: Record<string, unknown> }
	| { ok: false; errors: Record<string, string> } {
	const params: Record<string, unknown> = {};
	const errors: Record<string, string> = {};
	for (const field of fields) {
		const raw = values[field.name] ?? "";
		if (field.kind === "boolean") {
			// An optional switch nobody touched has no value; sending false
			// would trip skills that reject inputs they no longer accept.
			if (raw !== "" || field.required) params[field.name] = raw === "true";
			continue;
		}
		const text = raw.trim();
		if (text === "") {
			if (field.required) errors[field.name] = "This field is required.";
			continue;
		}
		switch (field.kind) {
			case "text":
				params[field.name] = raw;
				break;
			case "number":
			case "integer": {
				const number = Number(text);
				if (!Number.isFinite(number)) errors[field.name] = "Enter a number.";
				else if (field.kind === "integer" && !Number.isInteger(number))
					errors[field.name] = "Enter a whole number.";
				else params[field.name] = number;
				break;
			}
			case "choice": {
				const choice = field.choices.find((entry) => entry.label === raw);
				if (choice) params[field.name] = choice.value;
				else errors[field.name] = "Pick one of the choices.";
				break;
			}
			case "list":
			case "group": {
				try {
					const parsed: unknown = JSON.parse(text);
					if (field.kind === "list" ? Array.isArray(parsed) : isRecord(parsed))
						params[field.name] = parsed;
					else
						errors[field.name] =
							field.kind === "list"
								? "Enter a JSON list, like [1, 2]."
								: 'Enter a JSON object, like {"name": "value"}.';
				} catch {
					errors[field.name] = "Enter valid JSON.";
				}
				break;
			}
		}
	}
	return Object.keys(errors).length > 0
		? { ok: false, errors }
		: { ok: true, params };
}
