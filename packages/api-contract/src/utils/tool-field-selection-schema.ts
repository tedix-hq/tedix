import type { ToolJsonSchema } from "../schemas/tools";

const FIELD_SELECTION_SCHEMA = {
	type: "array",
	items: { type: "string", minLength: 1 },
	description:
		"Reserved runtime argument: return only these dotted response paths (for example data.id and data.title). Arrays retain their structure; missing paths are omitted. Applied before result limits and storage. An empty array selects no fields.",
} as const;

export function withFieldSelectionSchema(
	schema: ToolJsonSchema,
	options?: { native?: boolean },
): ToolJsonSchema {
	return {
		...schema,
		properties: {
			...schema.properties,
			_fields: options?.native
				? {
						...FIELD_SELECTION_SCHEMA,
						description: `${FIELD_SELECTION_SCHEMA.description} Native MCP calls return the full result if the selected fields would violate the advertised output schema.`,
					}
				: FIELD_SELECTION_SCHEMA,
		},
	};
}
