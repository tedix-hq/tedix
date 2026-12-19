import type { appTools } from "../../schema/tools";
import { jsonEqual } from "./mcp-tool-source";

type ToolRow = typeof appTools.$inferSelect;

export function diffForkTool(sourceTool: ToolRow, targetTool: ToolRow) {
	const inputSchemaChanged = !jsonEqual(
		sourceTool.inputSchema,
		targetTool.inputSchema,
	);
	const outputSchemaChanged = !jsonEqual(
		sourceTool.outputSchema,
		targetTool.outputSchema,
	);
	const descriptionChanged = sourceTool.description !== targetTool.description;
	const metadataChanged =
		sourceTool.title !== targetTool.title ||
		!jsonEqual(sourceTool.icons, targetTool.icons) ||
		sourceTool.executionTaskSupport !== targetTool.executionTaskSupport ||
		!jsonEqual(sourceTool.annotations, targetTool.annotations) ||
		(sourceTool.writeCapability ?? null) !==
			(targetTool.writeCapability ?? null) ||
		!jsonEqual(sourceTool.meta, targetTool.meta);
	const provenanceChanged =
		sourceTool.schemaDialect !== targetTool.schemaDialect ||
		sourceTool.schemaSource !== targetTool.schemaSource ||
		sourceTool.schemaSourceRef !== targetTool.schemaSourceRef ||
		sourceTool.schemaSourceHash !== targetTool.schemaSourceHash ||
		sourceTool.schemaSyncedAt !== targetTool.schemaSyncedAt;

	return {
		schemaChanged:
			inputSchemaChanged || outputSchemaChanged || provenanceChanged,
		provenanceChanged,
		descriptionChanged,
		metadataChanged,
	};
}
