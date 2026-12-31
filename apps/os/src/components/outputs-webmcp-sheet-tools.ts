import { outputsContract } from "@tedix/api-contract/contracts/os-workspaces-outputs";
import { SheetCellSourceSchema } from "@tedix/api-contract/schemas/os-sheet-source";
import type {
	WebMcpToolDef,
	WebMcpToolResult,
} from "@tedix/webmcp-core/model-context";
import { webMcpError, webMcpResult } from "@tedix/webmcp-core/model-context";
import {
	MAX_SHEET_COLUMNS,
	MAX_SHEET_RANGE_ROWS,
	MAX_SHEET_ROWS,
	parseSheetCells,
} from "@/components/outputs-webmcp-documents";
import {
	clientOptions,
	EXPECTED_REVISION_DESCRIPTION,
	invalidateOutputQueries,
	loadRuntime,
	MISSING_EXPECTED_REVISION,
	nonNegativeInt,
	outputDeepLink,
	requiredRevision,
	revisionWriteError,
	type OutputsWebMcpDeps,
} from "@/components/outputs-webmcp-helpers";
import {
	contractInputSchema,
	deriveToolSchema,
} from "@/lib/webmcp/derive-schema";
import { optionalString } from "@tedix/worker-kit/text";

const SET_SHEET_RANGE_SCHEMA = deriveToolSchema(
	contractInputSchema(outputsContract.setSheetRange),
	{
		// The whole rectangle is contract-shaped, so `cells` (row/column caps,
		// the 4000-char string cell cap) derives directly.
		pick: [
			"outputId",
			"startRow",
			"startColumn",
			"cells",
			"source",
			"expectedRevision",
			"note",
		],
		require: ["expectedRevision"],
		override: {
			outputId: { description: "Sheet output id." },
			startRow: {
				description: "Zero-based row the rectangle's first row lands on.",
			},
			startColumn: {
				description:
					"Zero-based column the rectangle's first cell lands on; the rectangle must fit the sheet's current column count.",
			},
			cells: {
				description: `Rows of cell values, written top-to-bottom from (startRow, startColumn). Max ${MAX_SHEET_RANGE_ROWS} rows per call and ${MAX_SHEET_COLUMNS} cells per row; the sheet caps at ${MAX_SHEET_ROWS} rows.`,
			},
			expectedRevision: { description: EXPECTED_REVISION_DESCRIPTION },
			note: { description: "Optional revision message describing the edit." },
		},
	},
);

export function buildSheetTool(deps: OutputsWebMcpDeps): WebMcpToolDef {
	return {
		name: "set_sheet_range",
		annotations: {
			readOnlyHint: false,
			untrustedContentHint: false,
			consequentialHint: true,
		},
		description:
			"Write a rectangle of cells or attach an original file version and location to one figure at zero-based coordinates. Pass read_output's revision as expectedRevision. For a source-only edit send cells: [].",
		inputSchema: SET_SHEET_RANGE_SCHEMA,
		execute: async (args, executeOptions): Promise<WebMcpToolResult> => {
			try {
				const outputId = optionalString(args["outputId"]);
				if (!outputId) return webMcpError("outputId is required");
				const expectedRevision = requiredRevision(args["expectedRevision"]);
				if (expectedRevision === null) {
					return webMcpError(MISSING_EXPECTED_REVISION);
				}
				const startRow = nonNegativeInt(args["startRow"]);
				const startColumn = nonNegativeInt(args["startColumn"]);
				if (startRow === null || startColumn === null) {
					return webMcpError(
						"startRow and startColumn are required zero-based non-negative integers (numeric coordinates, not A1 notation)",
					);
				}
				const source = SheetCellSourceSchema.nullable()
					.optional()
					.safeParse(args["source"]);
				if (!source.success)
					return webMcpError(
						"Enter a file version and a valid source location.",
					);
				const rawCells = args["cells"];
				const cells =
					source.data !== undefined &&
					Array.isArray(rawCells) &&
					rawCells.length === 0
						? []
						: parseSheetCells(rawCells);
				if (typeof cells === "string") return webMcpError(cells);
				const note = optionalString(args["note"])?.trim();
				const runtime = await loadRuntime();
				const result = await runtime.osApi.osWorkspaces.outputs.setSheetRange(
					{
						outputId,
						startRow,
						startColumn,
						cells,
						source: source.data,
						expectedRevision,
						...(note ? { note } : {}),
					},
					...clientOptions(executeOptions),
				);
				const refreshStatus = await invalidateOutputQueries(
					runtime,
					deps,
					outputId,
				);
				const content = result.revision.content;
				return webMcpResult(
					{
						outputId,
						revision: result.revision.revision,
						...refreshStatus,
						rowsWritten: cells.length,
						...(content.kind === "sheet"
							? { rowCount: content.rows.length }
							: {}),
					},
					outputDeepLink(outputId),
				);
			} catch (error) {
				return revisionWriteError(error);
			}
		},
	};
}
