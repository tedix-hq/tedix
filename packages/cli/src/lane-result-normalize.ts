import * as z from "zod";
import {
	commonFields,
	laneResultDeclarationSchema,
} from "./lane-result-schema";

// Structured Outputs requires an object root and every property to be required.
// Fields absent from an outcome use null; the strict outcome schema still decides
// which non-null fields are allowed and required when the dispatcher reads them.
// Nested objects (such as a blocked capability's optional note) follow the
// same rule: every property is required, and an optional one accepts null.
// The flat Codex parser drops those nulls again before the strict schema reads them.
const codexNullableNestedKeys = new Set<string>();
function requireNestedProperties(schema: unknown): void {
	if (Array.isArray(schema)) {
		for (const item of schema) requireNestedProperties(item);
		return;
	}
	if (typeof schema !== "object" || schema === null) return;
	const node = schema as {
		type?: unknown;
		properties?: Record<string, object>;
		required?: string[];
	};
	if (node.type === "object" && node.properties) {
		const required = new Set(node.required ?? []);
		for (const [key, property] of Object.entries(node.properties)) {
			if (required.has(key)) continue;
			node.properties[key] = { anyOf: [property, { type: "null" }] };
			codexNullableNestedKeys.add(key);
		}
		node.required = Object.keys(node.properties);
	}
	for (const [key, value] of Object.entries(node))
		if (key !== "required") requireNestedProperties(value);
}
export const codexResultVariants = laneResultDeclarationSchema.options.map(
	(option) => {
		const variant = z.toJSONSchema(option, {
			target: "draft-7",
			io: "input",
			override: ({ jsonSchema }) => {
				delete jsonSchema.default;
			},
		});
		// Structured Outputs cannot describe an object whose fields differ per
		// Work, so the output travels as JSON text and is parsed on arrival.
		if (variant.properties?.taskOutput)
			variant.properties.taskOutput = { type: "string" };
		for (const property of Object.values(variant.properties ?? {}))
			requireNestedProperties(property);
		return variant;
	},
);
export function dropNestedNulls(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(dropNestedNulls);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(
				([key, field]) => !(field === null && codexNullableNestedKeys.has(key)),
			)
			.map(([key, field]) => [key, dropNestedNulls(field)]),
	);
}
export const codexResultKeys = [
	...new Set(
		codexResultVariants.flatMap((variant) => Object.keys(variant.properties!)),
	),
];
export const laneResultKeyInstruction = [
	`Use only these result keys. All outcomes can use ${Object.keys(commonFields).join(", ")}, and outcome. Use taskOutput only when this brief describes a task contract. The optional note and summary strings are included in the Attempt summary. outcomeText echoes the accepted outcome.`,
	`Start every result with four short lines in plain language. Use these exact labels and replace the prompts with answers:
What changed: What can the person do now, or what remains unchanged?
Live: Is it available where they use it? Say Unknown if you haven't verified it or Not applicable if no release is needed.
Not checked: What still needs verification? Say None if nothing remains.
Action needed: What should the person do next? Say None if they need do nothing.
Put commits, tests and other technical evidence below these lines. Put the lines in your answer before the result declaration, or in the summary string if returning only JSON (use \\n between lines). Include them once. These labels are not JSON keys.`,
	...codexResultVariants.map(({ properties }) => {
		const fields = properties!;
		const outcome = (fields.outcome as { const: string }).const;
		const additional = Object.keys(fields).filter(
			(key) => key !== "outcome" && !Object.hasOwn(commonFields, key),
		);
		return `For ${outcome}, additional keys are ${additional.join(", ")}.`;
	}),
].join("\n");

// Strict Structured Outputs refuses oneOf at any depth. Zod writes oneOf for
// discriminated unions, whose variants never overlap, so anyOf accepts the same
// values. Only the schema sent to Codex changes.
function replaceOneOf(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(replaceOneOf);
	if (typeof schema !== "object" || schema === null) return schema;
	return Object.fromEntries(
		Object.entries(schema).map(([key, value]) => [
			key === "oneOf" && Array.isArray(value) ? "anyOf" : key,
			replaceOneOf(value),
		]),
	);
}

export const CodexLaneResultJsonSchema = {
	type: "object" as const,
	additionalProperties: false,
	properties: Object.fromEntries(
		codexResultKeys.map((key) => {
			const schemas = new Map(
				codexResultVariants.flatMap((variant) => {
					const property = variant.properties![key];
					const schema = replaceOneOf(property) as typeof property;
					return typeof schema === "object"
						? [[JSON.stringify(schema), schema] as const]
						: [];
				}),
			);
			if (
				codexResultVariants.some((variant) => !variant.required?.includes(key))
			)
				schemas.set('"null"', { type: "null" });
			const variants = [...schemas.values()];
			return [key, variants.length === 1 ? variants[0]! : { anyOf: variants }];
		}),
	),
	required: codexResultKeys,
};

export function normalizeResultField(
	value: unknown,
	schema: z.core.JSONSchema.BaseSchema | boolean | undefined,
	path: string,
	ignored: string[],
): unknown {
	if (!schema || typeof schema === "boolean") return value;
	if (typeof value === "string" && /^\d+$/.test(value.trim())) {
		// Structured Outputs wraps optional integers in an integer-or-null schema.
		const options = schema.anyOf;
		const nullableInteger =
			options?.length === 2 &&
			options.some(
				(option) => typeof option === "object" && option.type === "integer",
			) &&
			options.some(
				(option) => typeof option === "object" && option.type === "null",
			);
		if (schema.type === "integer" || nullableInteger) return Number(value);
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const kind = (value as { kind?: unknown }).kind;
	const shape =
		schema.properties ??
		schema.anyOf?.find((option) => {
			const discriminator =
				typeof option === "object" && option.properties?.kind;
			return typeof discriminator === "object" && discriminator.const === kind;
		})?.properties;
	if (!shape) return value;
	const fields = Object.entries(value).filter(([key]) => {
		if (Object.hasOwn(shape, key)) return true;
		ignored.push(`${path}.${key}`);
		return false;
	});
	return Object.fromEntries(
		fields.map(([key, field]) => [
			key,
			normalizeResultField(field, shape[key], `${path}.${key}`, ignored),
		]),
	);
}

export function normalizeCheckVersion(value: unknown): unknown {
	const commits =
		typeof value === "string"
			? value
					.trim()
					.replace(/^commits\s+/i, "")
					.split(/\s*,\s*|\s+/)
			: value;
	if (!Array.isArray(commits) || commits.length === 0) return value;
	if (
		!commits.every(
			(sha) => typeof sha === "string" && /^[a-f0-9]{40}$/i.test(sha),
		)
	)
		return value;
	// Tedix records the delivery as a sorted list of commit SHAs.
	return `commits ${commits
		.map((sha) => sha.toLowerCase())
		.sort()
		.join(", ")}`;
}
