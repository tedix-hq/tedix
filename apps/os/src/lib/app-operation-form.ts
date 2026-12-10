import type { JsonValue } from "@tedix/api-contract/schemas/common";

type Primitive = string | number | boolean;

/** One input a declared operation's JSON Schema names, as a form control. */
export type OperationField = {
	name: string;
	required: boolean;
	description?: string;
} & (
	| { kind: "string" | "number" | "integer" | "boolean" | "json" }
	| { kind: "enum"; options: Primitive[] }
);

/** What a person has entered so far, by field name. */
export type OperationFormValues = Record<string, string | boolean | undefined>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The fields of an operation's input schema; nested shapes become JSON text. */
export function operationFields(input: Record<string, unknown>) {
	const properties = isRecord(input.properties) ? input.properties : {};
	const required = new Set(
		Array.isArray(input.required) ? (input.required as string[]) : [],
	);
	return Object.entries(properties).map(([name, schema]): OperationField => {
		const declared = isRecord(schema) ? schema : {};
		const base = {
			name,
			required: required.has(name),
			...(typeof declared.description === "string"
				? { description: declared.description }
				: {}),
		};
		const options = Array.isArray(declared.enum)
			? declared.enum.filter((option): option is Primitive =>
					["string", "number", "boolean"].includes(typeof option),
				)
			: [];
		if (
			options.length > 0 &&
			options.length === (declared.enum as unknown[]).length
		)
			return { ...base, kind: "enum", options };
		switch (declared.type) {
			case "string":
			case "number":
			case "integer":
			case "boolean":
				return { ...base, kind: declared.type };
			default:
				return { ...base, kind: "json" };
		}
	});
}

/**
 * The input a form describes, or one message per field that cannot be sent.
 * Only the obvious mistakes are caught here; the server checks the whole
 * schema and its message is shown when it disagrees.
 */
export function buildOperationInput(
	fields: OperationField[],
	values: OperationFormValues,
):
	| { ok: true; input: Record<string, JsonValue> }
	| { ok: false; errors: Record<string, string> } {
	const input: Record<string, JsonValue> = {};
	const errors: Record<string, string> = {};
	for (const field of fields) {
		const value = values[field.name];
		if (field.kind === "boolean") {
			if (value !== undefined) input[field.name] = value === true;
			else if (field.required) input[field.name] = false;
			continue;
		}
		const text = typeof value === "string" ? value : "";
		const blank = field.kind === "string" ? text === "" : text.trim() === "";
		if (blank) {
			if (field.required) errors[field.name] = "Required";
			continue;
		}
		if (field.kind === "string") {
			input[field.name] = text;
		} else if (field.kind === "number" || field.kind === "integer") {
			const parsed = Number(text);
			if (!Number.isFinite(parsed)) errors[field.name] = "Enter a number";
			else if (field.kind === "integer" && !Number.isInteger(parsed))
				errors[field.name] = "Enter a whole number";
			else input[field.name] = parsed;
		} else if (field.kind === "enum") {
			const option = field.options.find((option) => String(option) === text);
			if (option === undefined)
				errors[field.name] = "Choose one of the options";
			else input[field.name] = option;
		} else {
			try {
				input[field.name] = JSON.parse(text) as JsonValue;
			} catch {
				errors[field.name] = "Enter valid JSON";
			}
		}
	}
	return Object.keys(errors).length > 0
		? { ok: false, errors }
		: { ok: true, input };
}
