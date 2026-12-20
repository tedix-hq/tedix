import {
	EMPTY_TOOL_INPUT_SCHEMA,
	type ToolInputJsonSchema,
	ToolInputJsonSchemaSchema,
	type ToolJsonSchema,
	ToolJsonSchemaSchema,
} from "@tedix/api-contract/schemas/tools";

export function normalizeToolJsonSchema(schema: unknown): ToolInputJsonSchema {
	const parsed = ToolInputJsonSchemaSchema.safeParse(schema);
	return parsed.success ? parsed.data : EMPTY_TOOL_INPUT_SCHEMA;
}

export function normalizeOutputJsonSchema(
	schema: unknown,
): ToolJsonSchema | null {
	if (schema == null) return null;
	const parsed = ToolJsonSchemaSchema.safeParse(schema);
	return parsed.success ? parsed.data : null;
}
