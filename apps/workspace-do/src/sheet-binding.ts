import { CallNotApplied, parseInput } from "./call-failure";
import type { RevisionRef, UndoPlan } from "@tedix/agent-governance/types";
import { wrapBinding } from "@tedix/agent-governance/wrap-binding";
import {
	OsOutputContentInputSchema,
	OsOutputContentSchema,
	OsOutputPatchSchema,
	type OsOutputContent,
} from "@tedix/api-contract/schemas/os-output-content";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { OsSheetChartSourceSchema } from "@tedix/api-contract/schemas/os-output-presentation";
import { setSheetRangeInput } from "@tedix/api-contract/schemas/os-output-patch-procedures";
import type { SheetCellSource } from "@tedix/api-contract/schemas/os-sheet-source";
import {
	applySheetColumnConversion,
	SheetConversionError,
	type ConversionFormat,
} from "@tedix/api-contract/utils/sheet-column-conversion";
import {
	applySheetRange,
	SheetSourceEditError,
} from "@tedix/api-contract/utils/sheet-range";
import {
	OsWorkbookSheetSchema,
	type OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	rowRanges,
	rowRangeText,
} from "@tedix/api-contract/utils/sheet-changes";
import {
	filterEnd,
	filteredRows,
	uncomparedRows,
} from "@tedix/api-contract/utils/workbook-filter";
import { workbookColumnHeaders } from "@tedix/api-contract/utils/workbook-column-labels";
import { activeWorkbookSheet } from "@tedix/api-contract/utils/workbook-literals";
import { OS_SHEET_MAX_ROWS } from "@tedix/api-contract/utils/os-output-limits";
import type { BindingDeps } from "./bindings";
import type { OutputDetail } from "./data-port";

/** At most this many groups of rows are named in the note for the reply. */
const REVIEW_RANGES = 20;

export function buildSheetBinding(deps: BindingDeps) {
	const read = async (input: { outputId: string }) => {
		const output = await deps.data.getOutput(input.outputId);
		if (!output || output.content?.kind !== "sheet")
			throw new CallNotApplied("Sheet not found or unavailable");
		return {
			columnHeaders: workbookColumnHeaders(
				activeWorkbookSheet(output.content.workbook).columns,
			),
			...output,
			content: output.content,
		};
	};
	const sheetWrite = {
		riskTier: "bounded_write" as const,
		blastRadius: "single_resource" as const,
		before: async (args: unknown[]): Promise<RevisionRef | undefined> => {
			const output = await deps.data.getOutput(
				(args[0] as { outputId: string }).outputId,
			);
			return output?.revisionId ? { revisionId: output.revisionId } : undefined;
		},
		after: async (
			_args: unknown[],
			result: unknown,
		): Promise<RevisionRef | undefined> => {
			const output = result as OutputDetail;
			return output.revisionId ? { revisionId: output.revisionId } : undefined;
		},
		undo: (
			_args: unknown[],
			_result: unknown,
			before?: RevisionRef,
		): UndoPlan | undefined =>
			before ? { kind: "rollback_revision", toRevision: before } : undefined,
	};
	return wrapBinding(
		{
			read,
			filter: async (input: {
				outputId: string;
				expectedRevision: number;
				filter: Pick<
					NonNullable<OsWorkbookSheet["filter"]>,
					"row" | "endRow" | "columns" | "criteria" | "conditions"
				> | null;
			}) => {
				const { content, columnHeaders } = await read(input);
				const { workbook } = content;
				const active = activeWorkbookSheet(workbook);
				const sheet = { ...active };
				let reviewRows: number[] = [];
				let reviewNote: string | undefined;
				if (input.filter === null) delete sheet.filter;
				else {
					const filter = parseInput(
						OsWorkbookSheetSchema.shape.filter.unwrap(),
						input.filter,
					);
					const columns = [
						...filter.columns,
						...Object.keys(filter.criteria).map(Number),
						...Object.keys(filter.conditions ?? {}).map(Number),
					];
					for (const rule of Object.values(filter.conditions ?? {}))
						if (rule.kind === "openBalance" && rule.paidColumn !== undefined)
							columns.push(rule.paidColumn);
					if (
						(filter.row === -1 && !columnHeaders.length) ||
						filter.row > filter.endRow ||
						filter.endRow >= sheet.rows.length ||
						columns.some(
							(column) =>
								!Number.isInteger(column) ||
								column < 0 ||
								column >= sheet.columns.length,
						)
					)
						throw new CallNotApplied(
							"Choose a filter range inside the active sheet",
						);
					const previous = active.filter;
					const sameRange =
						previous?.row === filter.row && previous.endRow === filter.endRow;
					sheet.filter = {
						...filter,
						sort: sameRange ? previous.sort : null,
						rowOrder: sameRange
							? previous.rowOrder
							: Array.from(
									{ length: filter.endRow - filter.row },
									(_, i) => filter.row + i + 1,
								),
					};
					const { stays, hidden } = uncomparedRows(sheet);
					reviewRows = [...stays, ...hidden].sort((a, b) => a - b);
					const rows = (list: number[]) => {
						const { count, ranges } = rowRanges(list);
						const named = rowRangeText(
							{ count, ranges: ranges.slice(0, REVIEW_RANGES) },
							"and",
						);
						return ranges.length > REVIEW_RANGES
							? `${count} rows, among them ${named}`
							: `${count === 1 ? "Row" : "Rows"} ${named}`;
					};
					const total = filterEnd(sheet.rows.length, filter) - filter.row;
					if (reviewRows.length)
						reviewNote = [
							stays.length &&
								`${rows(stays)}: the date is missing or cannot be read, so the filter cannot compare it. These rows stay visible even if they do not match.`,
							hidden.length &&
								`${rows(hidden)}: the amount is missing or cannot be read, so these rows are hidden.`,
							`${total - filteredRows(sheet).size} of ${total} rows show. Say all of this in your reply.`,
						]
							.filter(Boolean)
							.join(" ");
				}
				const output = await deps.data.reviseOutput({
					outputId: input.outputId,
					expectedRevision: input.expectedRevision,
					content: {
						...content,
						workbook: {
							...workbook,
							sheets: workbook.sheets.map((tab) =>
								tab.id === sheet.id ? sheet : tab,
							),
						},
					},
					actorId: deps.actor.id,
				});
				// First, so a long sheet does not push it out of the result.
				return { ...(reviewNote ? { reviewNote } : {}), reviewRows, ...output };
			},
			convert: async (input: {
				outputId: string;
				expectedRevision: number;
				column: number;
				format: ConversionFormat;
				firstRowIsHeader?: boolean;
			}) => {
				const options = parseInput(
					setSheetRangeInput.shape.convert.unwrap(),
					input,
				);
				const { content } = await read(input);
				let converted: ReturnType<typeof applySheetColumnConversion>;
				try {
					converted = applySheetColumnConversion(content, options);
				} catch (error) {
					if (error instanceof SheetConversionError)
						throw new CallNotApplied(error.message);
					throw error;
				}
				const output = await deps.data.reviseOutput({
					outputId: input.outputId,
					expectedRevision: input.expectedRevision,
					content: OsOutputContentSchema.parse(converted.content),
					actorId: deps.actor.id,
				});
				return { ...output, conversion: converted.conversion };
			},
			readChart: async (input: unknown) => {
				const source = parseInput(OsSheetChartSourceSchema, input);
				const { content } = await read(source);
				const { renderSheetChartSnapshot } =
					await import("@tedix/api-contract/utils/os-sheet-chart-snapshot");
				return renderSheetChartSnapshot(
					content,
					source.sheetId,
					source.chartId,
				);
			},
			replace: async (input: {
				outputId: string;
				expectedRevision: number;
				content: unknown;
			}) => {
				await read(input);
				const content = canonicalizeOutputContent(
					parseInput(OsOutputContentInputSchema, input.content),
				);
				if (content.kind !== "sheet")
					throw new CallNotApplied("Expected sheet content");
				return deps.data.reviseOutput({
					outputId: input.outputId,
					expectedRevision: input.expectedRevision,
					content,
					actorId: deps.actor.id,
				});
			},
			edit: async (input: {
				outputId: string;
				expectedRevision: number;
				startRow: number;
				startColumn: number;
				cells: Extract<OsOutputContent, { kind: "sheet" }>["rows"];
				source?: SheetCellSource | null;
			}) => {
				const output = await read(input);
				const patch = parseInput(OsOutputPatchSchema, {
					kind: "sheet",
					expectedRevision: input.expectedRevision,
					startRow: input.startRow,
					startColumn: input.startColumn,
					cells: input.cells,
				});
				if (
					patch.kind !== "sheet" ||
					patch.startRow === undefined ||
					patch.startColumn === undefined
				)
					throw new CallNotApplied(
						"Expected sheet edits with a start row and column",
					);
				const source = parseInput(
					setSheetRangeInput.shape.source,
					input.source,
				);
				const width = Math.max(0, ...patch.cells.map((row) => row.length));
				if (source !== undefined && (patch.cells.length > 1 || width > 1))
					throw new CallNotApplied("A source edit targets one cell.");
				if (patch.startColumn + width > output.content.columns.length)
					throw new CallNotApplied(
						"The edited range exceeds the sheet columns; replace content to add columns first",
					);
				if (patch.startRow + patch.cells.length > OS_SHEET_MAX_ROWS)
					throw new CallNotApplied(
						`The edited range exceeds the ${OS_SHEET_MAX_ROWS}-row sheet limit`,
					);
				let content: OsOutputContent;
				try {
					content = OsOutputContentSchema.parse(
						applySheetRange(
							output.content,
							patch.startRow,
							patch.startColumn,
							patch.cells,
							undefined,
							source,
						),
					);
				} catch (error) {
					if (error instanceof SheetSourceEditError)
						throw new CallNotApplied(error.message);
					throw error;
				}
				return deps.data.reviseOutput({
					outputId: input.outputId,
					expectedRevision: patch.expectedRevision,
					content,
					actorId: deps.actor.id,
				});
			},
		},
		{
			compliance: deps.compliance,
			accountability: deps.accountability,
			actor: deps.actor,
			source: deps.source,
			onRecorded: deps.onRecorded,
			resource: "output",
			methods: {
				read: { riskTier: "read", blastRadius: "none" },
				readChart: { riskTier: "read", blastRadius: "none" },
				replace: sheetWrite,
				filter: sheetWrite,
				convert: sheetWrite,
				edit: sheetWrite,
			},
		},
	);
}
