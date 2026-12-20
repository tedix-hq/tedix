import { expect, it } from "vite-plus/test";
import {
	derefSchema,
	normalizeOpenApiSchema,
} from "./openapi-schema-normalize";

it("normalizes repeated local references and terminates recursive ones", () => {
	const ref = "#/components/schemas/folder~1node~0";
	const spec = {
		components: {
			schemas: {
				"folder/node~": {
					type: "object",
					properties: {
						name: { type: "string", example: "root" },
						child: { $ref: ref },
					},
				},
			},
		},
	};

	const normalizedNode = {
		type: "object",
		properties: {
			name: { type: "string", examples: ["root"] },
			child: {
				type: "object",
				additionalProperties: true,
				description: `Recursive OpenAPI schema reference ${ref} omitted to keep the MCP tool schema finite.`,
			},
		},
	};
	expect(
		normalizeOpenApiSchema(
			derefSchema(spec, { anyOf: [{ $ref: ref }, { $ref: ref }] }),
		),
	).toEqual({ anyOf: [normalizedNode, normalizedNode] });
});
