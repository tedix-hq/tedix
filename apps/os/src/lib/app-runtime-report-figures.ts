import { OsSlideSheetSourceSchema } from "@tedix/api-contract/schemas/os-output-presentation";
import { OS_SLIDE_TABLE_MAX_ROWS } from "@tedix/api-contract/utils/os-output-limits";
import {
	omittedPivotRows,
	parseWorkbookRange,
	workbookRangeText,
} from "@tedix/api-contract/utils/os-workbook-pivot";
import { FORMULA_REFERENCE } from "@tedix/api-contract/utils/workbook-formula-references";
import type {
	OsWorkbook,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import type { DocFigureRange, FigureLink } from "./doc-figure-claims";
import { sheetSourceHref } from "./sheet-source-link";
import { z } from "zod";
import { osApi } from "@/lib/api";
import { everyPage } from "@/lib/query-options/workspaces";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";

export async function listWorkspaceSheets(workspaceId: string) {
	const { list } = osApi.osWorkspaces.outputs;
	const input = {
		workspaceId,
		kind: "sheet",
		status: "active",
		limit: 100,
	} as const;
	const { items } = await everyPage(await list(input), (offset) =>
		list({ ...input, offset }),
	);
	return items.map(({ id, title }) => ({ id, title }));
}

export async function callReportFigures(
	workspaceId: string,
	method: string,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	if (method === "doc.figures.sheets")
		return { ok: true, value: await listWorkspaceSheets(workspaceId) };

	const { get } = osApi.osWorkspaces.outputs;
	if (method === "doc.figures.tabs") {
		const outputId = z.uuid().safeParse(args);
		if (!outputId.success) return { ok: false, error: "bad_arguments" };
		const { output, currentRevision } = await get({
			workspaceId,
			outputId: outputId.data,
		});
		if (
			output.workspaceId !== workspaceId ||
			output.status !== "active" ||
			currentRevision.content.kind !== "sheet"
		)
			return { ok: false, error: "not_permitted" };
		return {
			ok: true,
			value: currentRevision.content.workbook.sheets
				.filter(({ hidden }) => !hidden)
				.map(({ id, name }) => ({ id, name })),
		};
	}
	if (
		["doc.figures.values", "doc.figures.check", "doc.figures.review"].includes(
			method,
		)
	) {
		const result = await readReportFigures(
			workspaceId,
			args,
			method === "doc.figures.review",
		);
		return result.ok && method === "doc.figures.values"
			? { ok: true, value: result.value.rows }
			: result;
	}
	return { ok: false, error: "unknown_method" };
}

export async function readReportFigures(
	workspaceId: string,
	args: unknown,
	withCells = false,
): Promise<
	| { ok: false; error: "bad_arguments" | "not_permitted" }
	| {
			ok: true;
			value: {
				rows: string[][];
				revisionId: string;
				detail?: DocFigureRange;
				pivot?: { omittedRows: number };
			};
	  }
> {
	const request = OsSlideSheetSourceSchema.safeParse(args);
	if (!request.success || request.data.kind !== "table")
		return { ok: false, error: "bad_arguments" };
	const range = parseWorkbookRange(request.data.range);
	if (
		!range ||
		range.columnEnd - range.columnStart !== 1 ||
		range.rowEnd - range.rowStart >= OS_SLIDE_TABLE_MAX_ROWS
	)
		return { ok: false, error: "bad_arguments" };
	const { output, currentRevision, sheetValues } =
		await osApi.osWorkspaces.outputs.get({
			workspaceId,
			outputId: request.data.outputId,
			sheetSelection: request.data,
		});
	const workbook =
		currentRevision.content.kind === "sheet"
			? currentRevision.content.workbook
			: undefined;
	const sheet = workbook?.sheets.find(
		({ id, hidden }) => id === request.data.sheetId && !hidden,
	);
	if (
		output.workspaceId !== workspaceId ||
		output.status !== "active" ||
		sheetValues?.kind !== "table" ||
		!workbook ||
		!sheet
	)
		return { ok: false, error: "not_permitted" };
	const rows = sheetValues.rows;
	const link = (
		target: OsWorkbookSheet,
		row: number,
		column: number,
	): FigureLink => {
		const address = workbookRangeText({
			rowStart: row,
			rowEnd: row,
			columnStart: column,
			columnEnd: column,
		});
		const version = currentRevision.revision;
		const tab = workbook.sheets.indexOf(target);
		const url = new URL(
			sheetSourceHref({ outputId: output.id, revision: version }),
			window.location.origin,
		);
		url.searchParams.set("view", "read");
		url.searchParams.set("cell", `${version}:${tab}:${row}:${column}`);
		return {
			label: `${output.title} · ${target.name}!${address}`,
			href: url.href,
		};
	};
	const detail = withCells
		? {
				title: output.title,
				tab: sheet.name,
				rows,
				cells: rows.map((_, index) => {
					const row = range.rowStart + index;
					const column = range.columnEnd;
					const cell = sheet.rows[row]?.[column];
					const contributors = sumContributors(
						cell?.input,
						workbook,
						sheet,
						link,
					);
					const original = cell?.source;
					if (original)
						contributors.unshift({
							label:
								original.locator.kind === "workbook"
									? `${original.locator.sheet}!${original.locator.range}`
									: "Original file",
							href: new URL(sheetSourceHref(original), window.location.origin)
								.href,
						});
					return { ...link(sheet, row, column), contributors };
				}),
			}
		: undefined;
	const pivot = sheet.pivot && {
		omittedRows: omittedPivotRows(workbook, sheet.pivot)?.count ?? 0,
	};
	return {
		ok: true,
		value: { rows, revisionId: currentRevision.id, detail, pivot },
	};
}

// Only direct refs in a plain SUM are contributors. An arbitrary formula may
// refer to cells it does not include in its result (such as an IF branch).
function sumContributors(
	input: string | undefined,
	workbook: OsWorkbook,
	sheet: OsWorkbookSheet,
	link: (sheet: OsWorkbookSheet, row: number, column: number) => FigureLink,
): FigureLink[] {
	const args = /^=SUM\s*\((.*)\)$/i.exec(input?.trim() ?? "")?.[1];
	if (!args) return [];
	const references = [...args.matchAll(FORMULA_REFERENCE)];
	if (!references.length) return [];
	const links = new Map<string, FigureLink>();
	let end = 0;
	for (const [index, reference] of references.entries()) {
		if (args.slice(end, reference.index).trim() !== (index ? "," : ""))
			return [];
		end = reference.index + reference[0].length;
		const [, prefix, address] = reference;
		const range = address && parseWorkbookRange(address.replace(/\s/gu, ""));
		const name = prefix?.slice(0, -1);
		const target = name
			? workbook.sheets.find(
					({ name: sheetName }) =>
						sheetName.toLowerCase() ===
						(name.startsWith("'")
							? name.slice(1, -1).replaceAll("''", "'")
							: name
						).toLowerCase(),
				)
			: sheet;
		if (
			!range ||
			!target ||
			target.hidden ||
			(range.rowEnd - range.rowStart + 1) *
				(range.columnEnd - range.columnStart + 1) >
				120
		)
			return [];
		for (let row = range.rowStart; row <= range.rowEnd; row++)
			for (
				let column = range.columnStart;
				column <= range.columnEnd;
				column++
			) {
				if (
					typeof target.rows[row]?.[column]?.value !== "number" &&
					!target.rows[row]?.[column]?.input.startsWith("=")
				)
					continue;
				const cell = link(target, row, column);
				links.set(cell.href, cell);
				if (links.size > 120) return [];
			}
	}
	return args.slice(end).trim() ? [] : [...links.values()];
}
