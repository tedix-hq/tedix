import type { JsonSchemaToolDescriptors } from "@cloudflare/codemode";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { withFieldSelectionSchema } from "@tedix/api-contract/utils/tool-field-selection-schema";
import { withConnectorAccountSchema } from "./connector-account";
import { withDestructiveApprovalSchema } from "./destructive-approval-schema";
import { retiredAliasOf } from "./retired-tool-alias-marker";
import type { AppTool } from "./server-context";
import { resolveWireAnnotations } from "./tool-registration-policy";

export function codeModeToolInputSchema(tool: AppTool) {
	return withFieldSelectionSchema(
		withConnectorAccountSchema(
			tool,
			withDestructiveApprovalSchema(tool, resolveWireAnnotations(tool)),
		),
	);
}

export function defineCodeModeToolSchema(
	schemas: JsonSchemaToolDescriptors,
	safeName: string,
	toolId: string,
	tool: AppTool,
): void {
	// Large catalogs omit inline types, so avoid projecting unused schemas.
	// Retired aliases stay callable but never appear in generated types.
	Object.defineProperty(schemas, safeName, {
		enumerable: retiredAliasOf(tool) === undefined,
		get: () => {
			const schema = codeModeToolInputSchema(tool);
			type InputSchema = JsonSchemaToolDescriptors[string]["inputSchema"];
			return {
				description: tool.description ?? toolId,
				inputSchema: {
					type: "object" as const,
					properties: (schema.properties ?? {}) as InputSchema["properties"],
					// Properties may $ref shared definitions, e.g. recursive JSON params.
					...(isRecord(schema.$defs)
						? { $defs: schema.$defs as InputSchema["$defs"] }
						: {}),
					...(isRecord(schema.definitions)
						? {
								definitions: schema.definitions as InputSchema["definitions"],
							}
						: {}),
				},
			};
		},
	});
}
