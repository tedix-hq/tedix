import { buildEditUserPrompt, isNonEmptySpec } from "@json-render/core";
import type { Spec } from "@json-render/core";
import { LAYOUT_CATALOG_YAML_PROMPT } from "@tedix/api-contract/generated/layout-catalog-prompt";
import * as z from "zod";
import type { AppTool } from "../server-context";

export function createDesignWidgetUiInputSchema() {
	return {
		toolId: z
			.string()
			.describe("The target tool's toolId to design a widget for"),
		appId: z.string().uuid().describe("The app UUID that owns the tool"),
		sampleData: z
			.record(z.string(), z.unknown())
			.optional()
			.describe("Sample output data from the tool to inform the UI design"),
		designGoal: z
			.string()
			.optional()
			.describe("Natural language description of the desired UI design"),
		currentSpec: z
			.record(z.string(), z.unknown())
			.optional()
			.describe(
				"Existing layout spec to refine (enables edit mode instead of generating from scratch)",
			),
		editMode: z
			.enum(["patch", "merge", "diff"])
			.optional()
			.describe(
				"Edit strategy when refining currentSpec. Default: merge (RFC 7396 deep merge)",
			),
	};
}

function truncateJson(value: unknown, maxChars: number): string {
	const str =
		typeof value === "string" ? value : JSON.stringify(value, null, 2);
	if (!str) return "";
	return str.length > maxChars
		? `${str.slice(0, maxChars)}... [truncated]`
		: str;
}

/**
 * Build the design prompt combining the layout catalog, tool info, sample data,
 * and the caller's design goal.
 */
export function buildDesignPrompt(params: {
	tool: Pick<AppTool, "toolId" | "title" | "description" | "outputSchema">;
	sampleData?: Record<string, unknown>;
	designGoal?: string;
	currentSpec?: Record<string, unknown>;
	editMode?: "patch" | "merge" | "diff";
}): string {
	const { tool, sampleData, designGoal, currentSpec, editMode } = params;

	if (currentSpec && isNonEmptySpec(currentSpec as unknown as Spec)) {
		const editInstruction = designGoal ?? "Refine this widget UI.";

		return buildEditUserPrompt({
			prompt: editInstruction,
			currentSpec: currentSpec as unknown as Spec,
			config: { modes: [editMode ?? "merge"] },
			format: "yaml",
		});
	}

	const lines: (string | undefined)[] = [
		LAYOUT_CATALOG_YAML_PROMPT,
		"",
		"---",
		"",
		"DESIGN TASK:",
		"",
		`Tool: ${tool.toolId}`,
		`Title: ${tool.title}`,
		tool.description ? `Description: ${tool.description}` : undefined,
		"",
		tool.outputSchema
			? `Output Schema:\n\`\`\`json\n${truncateJson(tool.outputSchema, 2000)}\n\`\`\``
			: undefined,
		"",
		sampleData
			? `Sample Data:\n\`\`\`json\n${truncateJson(sampleData, 4000)}\n\`\`\``
			: undefined,
		"",
		designGoal
			? `Design Goal: ${designGoal}`
			: "Design Goal: Create a clean, functional widget UI that displays the tool's output data effectively.",
		"",
		"Generate a json-render spec using YAML format.",
		"Include realistic sample data in the state based on the output schema and sample data provided.",
	];

	return lines.filter((line) => line !== undefined).join("\n");
}
