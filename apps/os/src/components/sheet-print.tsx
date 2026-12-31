import "./output-views.css";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { z } from "zod";
import {
	OsWorkbookSchema,
	OsWorkbookSheetSchema,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { cellFormats } from "@tedix/api-contract/utils/workbook-color-rules";
import { formatWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";
import { isWorkbookGridLabel } from "@tedix/api-contract/utils/workbook-column-labels";
import { workbookPicturesByCell } from "@tedix/api-contract/utils/workbook-pictures";
import { invisibleRows } from "@tedix/api-contract/utils/workbook-filter";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { columnLabel } from "@/lib/sheet-grid";
import { sheetCellPaint } from "./sheet-read-cells";

export const sheetPrintContent = OsWorkbookSheetSchema.pick({
	name: true,
	columns: true,
	rows: true,
	pictures: true,
	colorRules: true,
	filter: true,
	hiddenRows: true,
	hiddenColumns: true,
})
	.extend(OsWorkbookSchema.pick({ locale: true, currency: true }).shape)
	.extend({ outputId: z.string().uuid() });

type SheetPrintContent = z.infer<typeof sheetPrintContent>;

// Break wide sheets into tables that fit across a page. Row and column
// headings keep cells identifiable when a sheet spans more than one page.
const COLUMNS_PER_TABLE = 8;

function SheetPrintTables({ content }: { content: SheetPrintContent }) {
	const { columns, rows } = content;
	const hiddenRows = invisibleRows(content);
	const hiddenColumns = new Set(content.hiddenColumns);
	const formatOf = cellFormats(content);
	const picturesByCell = workbookPicturesByCell(content.pictures);
	const bands = new Map<
		number,
		{ firstRow: number; endRow: number; endColumn: number }
	>();
	function include(column: number, row?: number) {
		if (hiddenColumns.has(column)) return;
		const start = Math.floor(column / COLUMNS_PER_TABLE) * COLUMNS_PER_TABLE;
		const band = bands.get(start) ?? {
			firstRow: rows.length,
			endRow: 0,
			endColumn: start,
		};
		band.endColumn = Math.max(band.endColumn, column + 1);
		if (row !== undefined) {
			band.firstRow = Math.min(band.firstRow, row);
			band.endRow = Math.max(band.endRow, row + 1);
		}
		bands.set(start, band);
	}
	for (const [index, column] of columns.entries()) {
		if (!isWorkbookGridLabel(column, index)) include(index);
	}
	rows.forEach((row, rowIndex) => {
		if (hiddenRows.has(rowIndex)) return;
		row.forEach((cell, columnIndex) => {
			if (!cell?.input && cell?.value == null && !cell?.format) return;
			include(columnIndex, rowIndex);
		});
	});
	for (const { row, column } of content.pictures ?? []) {
		if (!hiddenRows.has(row)) include(column, row);
	}
	return [...bands.entries()]
		.sort(([left], [right]) => left - right)
		.map(([start, { firstRow, endRow, endColumn }]) => {
			const indices = Array.from(
				{ length: endColumn - start },
				(_, i) => start + i,
			).filter((column) => !hiddenColumns.has(column));
			return (
				<Table key={start} containerClassName="sheet-print-table">
					<TableHeader>
						<TableRow>
							<TableCell />
							{indices.map((columnIndex) => {
								const column = columns[columnIndex];
								const letter = columnLabel(columnIndex);
								return (
									<TableHead key={columnIndex}>
										{column &&
										!isWorkbookGridLabel(column, columnIndex) &&
										column.label !== letter
											? `${letter} · ${column.label}`
											: letter}
									</TableHead>
								);
							})}
						</TableRow>
					</TableHeader>
					<TableBody>
						{rows.slice(firstRow, endRow).map((row, rowIndex) =>
							hiddenRows.has(firstRow + rowIndex) ? null : (
								<TableRow key={rowIndex}>
									<TableHead scope="row">{firstRow + rowIndex + 1}</TableHead>
									{indices.map((columnIndex) => {
										const cell = row[columnIndex] ?? null;
										const { background, ...paint } = sheetCellPaint(
											cell,
											formatOf(cell, firstRow + rowIndex, columnIndex),
										);
										return (
											<TableCell
												key={columnIndex}
												style={{ ...paint, backgroundColor: background }}
											>
												{formatWorkbookNumber(cell, content)}
												{picturesByCell
													.get(`${firstRow + rowIndex}:${columnIndex}`)
													?.map((picture, index) => (
														<img
															key={index}
															src={picture.src}
															alt={picture.alt || "Spreadsheet picture"}
															style={{
																display: "block",
																width: picture.width,
																maxWidth: "100%",
																aspectRatio: `${picture.width} / ${picture.height}`,
																maxHeight: "180mm",
																objectFit: "contain",
															}}
														/>
													))}
											</TableCell>
										);
									})}
								</TableRow>
							),
						)}
					</TableBody>
				</Table>
			);
		});
}

export function SheetPrint({ content }: { content: SheetPrintContent }) {
	const container = useRef<HTMLDivElement>(null);
	const [printing, setPrinting] = useState(false);
	useEffect(() => {
		function beforePrint() {
			if (container.current?.closest("[hidden], [inert], .hidden")) return;
			// Build the full table only when requested. The browser takes its
			// layout snapshot as soon as the beforeprint handler returns.
			flushSync(() => setPrinting(true));
		}
		function afterPrint() {
			setPrinting(false);
		}
		window.addEventListener("beforeprint", beforePrint);
		window.addEventListener("afterprint", afterPrint);
		return () => {
			window.removeEventListener("beforeprint", beforePrint);
			window.removeEventListener("afterprint", afterPrint);
		};
	}, []);
	return (
		<div ref={container} className="contents">
			{printing && (
				<article className="output-print sheet-print">
					<h1>{content.name}</h1>
					<SheetPrintTables content={content} />
				</article>
			)}
		</div>
	);
}
