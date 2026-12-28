import {
	EMPTY_TOOL_INPUT_SCHEMA,
	type ToolInputJsonSchema,
	ToolInputJsonSchemaSchema,
	type ToolJsonSchema,
	ToolJsonSchemaSchema,
} from "../schemas/tools";

export function normalizeMcpInputSchema(schema: unknown): ToolInputJsonSchema {
	const parsed = ToolInputJsonSchemaSchema.safeParse(schema);
	return parsed.success ? parsed.data : EMPTY_TOOL_INPUT_SCHEMA;
}

export function normalizeMcpOutputSchema(
	schema: unknown,
): ToolJsonSchema | null {
	if (schema == null) return null;
	const parsed = ToolJsonSchemaSchema.safeParse(schema);
	return parsed.success ? parsed.data : null;
}
