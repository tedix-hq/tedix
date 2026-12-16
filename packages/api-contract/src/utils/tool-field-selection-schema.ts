import type { ToolJsonSchema } from "../schemas/tools";

export const MAX_RESPONSE_FIELDS = 100;
export const MAX_RESPONSE_FIELD_LENGTH = 256;

const FIELD_SELECTION_SCHEMA = {
	type: "array",
	maxItems: MAX_RESPONSE_FIELDS,
	items: { type: "string", minLength: 1, maxLength: MAX_RESPONSE_FIELD_LENGTH },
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
