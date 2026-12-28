import { normalizeMcpInputSchema } from "@tedix/api-contract/utils/normalize-tool-schema";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { CatalogMcpTool } from "../../schema/catalog-mcp";
import type { ToolDriftReportItem } from "./drift-reports";
import { jsonEqual } from "./mcp-tool-source";
import {
	mcpToolOutputSchema,
	normalizeExecutionTaskSupport,
	normalizeToolAnnotations,
	normalizeToolIcons,
	normalizeToolMeta,
	normalizeToolTitle,
	type ToolMetadataSnapshot,
} from "./tool-metadata";

export type UpstreamTool = {
	name: string;
	title?: unknown;
	description?: string;
	inputSchema?: unknown;
	outputSchema?: unknown;
	icons?: unknown;
	execution?: unknown;
	annotations?: unknown;
	_meta?: unknown;
};

function normalizeUpstreamTool(tool: UpstreamTool) {
	const annotations = normalizeToolAnnotations(tool.annotations);
	return {
		toolName: tool.name,
		description: tool.description,
		inputSchema: normalizeMcpInputSchema(tool.inputSchema),
		outputSchema: mcpToolOutputSchema(tool.outputSchema, annotations),
		metadata: {
			title: normalizeToolTitle(tool.title),
			icons: normalizeToolIcons(tool.icons),
			executionTaskSupport: normalizeExecutionTaskSupport(tool.execution),
			annotations,
			meta: normalizeToolMeta(tool._meta),
		},
	};
}

function snapshotMetadata(tool: CatalogMcpTool): ToolMetadataSnapshot {
	return {
		title: tool.title ?? null,
		icons: tool.icons ?? null,
		executionTaskSupport: tool.executionTaskSupport ?? null,
		annotations: tool.annotations ?? null,
		meta: tool.meta ?? null,
	};
}

function snapshotSchemas(tool: CatalogMcpTool) {
	return {
		currentSchema: (tool.inputSchema ?? undefined) as
			| Record<string, JsonValue>
			| undefined,
		currentOutputSchema: (tool.outputSchema ?? null) as Record<
			string,
			JsonValue
		> | null,
	};
}

function compareLiveTool(
	tool: ReturnType<typeof normalizeUpstreamTool>,
	snapshot: CatalogMcpTool | undefined,
): ToolDriftReportItem[] {
	const { toolName, description, inputSchema, outputSchema, metadata } = tool;
	if (!snapshot || snapshot.removedAt) {
		return [
			{
				toolName,
				driftType: "new_upstream",
				...(snapshot && { catalogToolId: snapshot.id }),
				upstreamSchema: inputSchema,
				upstreamOutputSchema: outputSchema,
				upstreamDescription: description,
				upstreamMetadata: metadata,
			},
		];
	}

	const drifts: ToolDriftReportItem[] = [];
	const catalogToolId = snapshot.id;
	if (
		!jsonEqual(inputSchema, snapshot.inputSchema) ||
		!jsonEqual(outputSchema, snapshot.outputSchema)
	) {
		drifts.push({
			toolName,
			driftType: "schema_changed",
			catalogToolId,
			...snapshotSchemas(snapshot),
			upstreamSchema: inputSchema,
			upstreamOutputSchema: outputSchema,
		});
	}
	if (description !== undefined && description !== snapshot.description) {
		drifts.push({
			toolName,
			driftType: "description_changed",
			catalogToolId,
			currentDescription: snapshot.description ?? undefined,
			upstreamDescription: description,
		});
	}
	const currentMetadata = snapshotMetadata(snapshot);
	if (!jsonEqual(metadata, currentMetadata)) {
		drifts.push({
			toolName,
			driftType: "metadata_changed",
			catalogToolId,
			currentMetadata,
			upstreamMetadata: metadata,
		});
	}
	return drifts;
}

export function diffUpstreamTools(
	liveTools: readonly UpstreamTool[],
	snapshot: readonly CatalogMcpTool[],
) {
	const snapshotByName = new Map(snapshot.map((tool) => [tool.toolName, tool]));
	const liveNames = new Set(liveTools.map((tool) => tool.name));
	const drifts: ToolDriftReportItem[] = [];
	let addedTools = 0;
	let changedTools = 0;

	const live = liveTools.map((rawTool) => {
		const tool = normalizeUpstreamTool(rawTool);
		const previous = snapshotByName.get(tool.toolName);
		const toolDrifts = compareLiveTool(tool, previous);
		drifts.push(...toolDrifts);
		if (toolDrifts[0]?.driftType === "new_upstream") addedTools++;
		else if (toolDrifts.length > 0) changedTools++;
		return { tool, previous };
	});

	const removed = snapshot.filter(
		(tool) => !tool.removedAt && !liveNames.has(tool.toolName),
	);
	for (const tool of removed) {
		drifts.push({
			toolName: tool.toolName,
			driftType: "removed_upstream",
			catalogToolId: tool.id,
			currentDescription: tool.description ?? undefined,
			...snapshotSchemas(tool),
			currentMetadata: snapshotMetadata(tool),
		});
	}

	return {
		live,
		removed,
		diff: { addedTools, removedTools: removed.length, changedTools, drifts },
	};
}
