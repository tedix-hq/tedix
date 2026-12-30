import { OsOutputContentInputSchema } from "@tedix/api-contract/schemas/os-output-content";
import type { KernelWriteRiskTier } from "@tedix/api-contract/utils/kernel-write-approval";
import { parseWorkbookRange } from "@tedix/api-contract/utils/os-workbook-pivot";
import { applyInputSchemaDefaults } from "@tedix/mcp-shared/schema-normalization";
import * as z from "zod";
import { isWorkCreateTool } from "./work-create-tool";
import {
	classifyWriteRisk,
	type McpTool,
	type ToolParamDefaults,
} from "./write-tool-policy";

/** Bounded room for record descriptions and drafts, including JSON overhead. */
const MAX_ARGS_JSON_LENGTH = 16_384;

/** Catch simple local references in new sheets built from columns and rows. */
function circularSheetFields(content: unknown): string[] {
	const parsed = OsOutputContentInputSchema.safeParse(content);
	if (!parsed.success || parsed.data.kind !== "sheet" || parsed.data.workbook)
		return [];
	const { columns, rows } = parsed.data;
	const fields: string[] = [];
	for (const [rowIndex, row] of rows.entries()) {
		for (const [columnIndex, value] of row.entries()) {
			if (
				columnIndex >= Math.max(1, columns.length) ||
				typeof value !== "string" ||
				!value.startsWith("=")
			)
				continue;
			const expression = value.slice(1).trim();
			const sum = /^SUM\s*\(\s*([$\w]+\s*(?::\s*[$\w]+)?)\s*\)$/i.exec(
				expression,
			);
			const range = parseWorkbookRange(
				sum ? sum[1]!.replace(/\s*:\s*/, ":") : expression,
			);
			if (
				range &&
				rowIndex >= range.rowStart &&
				rowIndex <= range.rowEnd &&
				columnIndex >= range.columnStart &&
				columnIndex <= range.columnEnd
			)
				fields.push(`content.rows.${rowIndex}.${columnIndex}`);
		}
	}
	return fields;
}

/**
 * Validate the LLM's pick against the write-capable tool list. Never trusted:
 * the toolName must be one of the write tools it was shown, undeclared args
 * are dropped, verified tenant defaults override model-supplied values for the
 * same declared param (operator config is ground truth for identifiers), every
 * required param must be present after filtering, and the serialized args are
 * size-capped — otherwise `null` (no heuristic fallback for writes).
 */
export function validateProposedCall(
	planned: { toolName: string; args: Record<string, unknown> },
	writes: McpTool[],
	paramDefaults: ToolParamDefaults | null,
	onInvalid?: (fields: string[]) => void,
): {
	tool: McpTool;
	args: Record<string, unknown>;
	riskTier: KernelWriteRiskTier;
} | null {
	const tool = writes.find((t) => t.name === planned.toolName);
	if (!tool) return null;
	const props = tool.inputSchema?.properties ?? {};
	const declared: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(planned.args)) {
		if (!(key in props)) continue; // drop undeclared params
		declared[key] = value;
	}
	if (paramDefaults) {
		for (const [key, value] of Object.entries(paramDefaults)) {
			if (key in props) declared[key] = value;
		}
	}
	// The gateway fills schema defaults before it checks the approval receipt,
	// so the stored call carries them too and its digest matches what runs.
	const args = applyInputSchemaDefaults(declared, { ...tool.inputSchema });
	const required = tool.inputSchema?.required ?? [];
	const missing = required.filter((key) => !(key in args));
	if (missing.length) {
		onInvalid?.(missing);
		return null;
	}
	try {
		if (JSON.stringify(args).length > MAX_ARGS_JSON_LENGTH) return null;
		const parsed = z
			.fromJSONSchema({ type: "object", ...tool.inputSchema } as Parameters<
				typeof z.fromJSONSchema
			>[0])
			.safeParse(args);
		if (!parsed.success) {
			onInvalid?.(
				parsed.error.issues.map((issue) => issue.path.map(String).join(".")),
			);
			return null;
		}
	} catch {
		return null;
	}
	if (
		/^os(?:\.|__)create_os_output$/.test(tool.name) &&
		args.kind === "sheet"
	) {
		const fields = circularSheetFields(args.content);
		if (fields.length) {
			onInvalid?.(fields);
			return null;
		}
	}
	if (
		isWorkCreateTool(tool.name) &&
		!["objectiveId", "projectId", "parentWorkItemId"].some(
			(key) => typeof args[key] === "string" && args[key] !== "",
		) &&
		!(
			typeof args.workClass === "string" &&
			["maintenance", "incident", "hygiene"].includes(args.workClass)
		)
	) {
		onInvalid?.(["objectiveId", "projectId", "parentWorkItemId", "workClass"]);
		return null;
	}
	return {
		tool,
		args,
		riskTier: classifyWriteRisk(tool, args),
	};
}
