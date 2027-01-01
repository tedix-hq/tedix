import { sheetCellAppearance } from "../lib/sheet-cell-appearance";
import { Fragment, useEffect, useRef, useState } from "react";
import type { SheetSourceLocator } from "@tedix/api-contract/schemas/os-sheet-source";
import {
	SHEET_SOURCE_PREVIEW_COLUMNS,
	SHEET_SOURCE_PREVIEW_ROWS,
	workbookSourceRange,
} from "@tedix/api-contract/utils/sheet-source";
import { officeSheetCellText } from "@tedix/api-contract/utils/office-file-blocks";
import { spreadsheetColumnLabel } from "@tedix/api-contract/utils/workbook-column-labels";
import type {
	OfficeFileContent,
	OfficePicture,
	OfficeWordPart,
} from "@tedix/api-contract/utils/office-file-read";
import { workbookPicturesByCell } from "@tedix/api-contract/utils/workbook-pictures";
import { slideChartMarkup } from "@tedix/api-contract/utils/os-workbook-charts";
import { slideTextWithoutLinks } from "@tedix/api-contract/utils/presentation-links";
import { getContrastColor } from "@tedix/design-tokens/color-contrast";
import { KumoTabs } from "@/components/kumo/tabs";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";

export function SheetPreview({
	content,
	sourceLocator,
}: {
	content: Extract<OfficeFileContent, { kind: "sheet" }>;
	sourceLocator?: Extract<SheetSourceLocator, { kind: "workbook" }>;
}) {
	const citedTab = sourceLocator
		? content.sheets.findIndex(({ name }) => name === sourceLocator.sheet)
		: -1;
	const [active, setActive] = useState(Math.max(0, citedTab));
	const body = useRef<HTMLDivElement>(null);
	const sheet = content.sheets[active] ?? content.sheets[0]!;
	const pictures = sheet.pictures ?? [];
	const picturesByCell = workbookPicturesByCell(pictures);
	const rowCount = Math.max(
		sheet.rows.length,
		...pictures.map(({ row }) => row + 1),
	);
	const widest = Math.max(
		sheet.rows.reduce((max, row) => Math.max(max, row.length), 0),
		...pictures.map(({ column }) => column + 1),
	);
	const range =
		sourceLocator && active === citedTab
			? workbookSourceRange(sourceLocator.range)
			: undefined;
	const start = range?.start;
	const end = range?.end;
	const located =
		start &&
		end &&
		end.row <= rowCount &&
		end.column <= widest &&
		end.row - start.row < SHEET_SOURCE_PREVIEW_ROWS &&
		end.column - start.column < SHEET_SOURCE_PREVIEW_COLUMNS;
	const rowOffset = located
		? Math.max(0, start.row - 4, end.row - SHEET_SOURCE_PREVIEW_ROWS)
		: 0;
	const columnOffset = located
		? Math.max(0, start.column - 2, end.column - SHEET_SOURCE_PREVIEW_COLUMNS)
		: 0;
	const rows = Array.from(
		{ length: Math.min(rowCount - rowOffset, SHEET_SOURCE_PREVIEW_ROWS) },
		(_, index) => sheet.rows[index + rowOffset] ?? [],
	);
	const width = Math.min(
		SHEET_SOURCE_PREVIEW_COLUMNS,
		Math.max(1, widest - columnOffset),
	);
	useEffect(() => {
		body.current
			?.querySelector("[data-source-start]")
			?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [active, sourceLocator]);
	const cellText = officeSheetCellText(sheet, { amounts: true });
	// Some programs save formulas without their results.
	const formulas = new Map(
		sheet.formulas
			.filter(
				({ row, column }) =>
					row >= rowOffset &&
					row < rowOffset + rows.length &&
					column >= columnOffset &&
					column < columnOffset + width,
			)
			.map(({ row, column, formula }) => [`${row}:${column}`, formula]),
	);
	const formats = new Map(
		sheet.cellFormats
			?.filter(
				({ row, column }) =>
					row >= rowOffset &&
					row < rowOffset + rows.length &&
					column >= columnOffset &&
					column < columnOffset + width,
			)
			.map(({ row, column, format }) => [`${row}:${column}`, format] as const),
	);
	return (
		<div ref={body} className="grid min-w-0 gap-2">
			{sourceLocator && (citedTab < 0 || (active === citedTab && !located)) && (
				<Text as="p" role="body">
					This cell or sheet is outside the preview. Download the original to
					check the location.
				</Text>
			)}
			{content.sheets.length > 1 && (
				<KumoTabs
					aria-label="Sheets"
					variant="underline"
					value={String(active)}
					onValueChange={(value) => setActive(Number(value))}
					tabs={content.sheets.map((item, index) => ({
						value: String(index),
						label: item.name,
					}))}
				/>
			)}
			{rows.length === 0 ? (
				<Text as="p" role="body" tone="secondary">
					This sheet is empty.
				</Text>
			) : (
				<Table
					scrollLabel={`${sheet.name}, ${rowOffset ? "cited rows" : "first rows"}`}
					containerClassName="max-h-[70vh] rounded-lg border border-kumo-line"
				>
					<TableHeader>
						<TableRow>
							<TableHead scope="col" className="w-12 text-right">
								<span className="sr-only">Row</span>
							</TableHead>
							{Array.from({ length: width }, (_, column) => (
								<TableHead key={column} scope="col">
									{spreadsheetColumnLabel(column + columnOffset)}
								</TableHead>
							))}
						</TableRow>
					</TableHeader>
					<TableBody>
						{rows.map((row, index) => {
							const rowIndex = index + rowOffset;
							return (
								<TableRow key={rowIndex}>
									<TableHead
										scope="row"
										className="text-right text-kumo-subtle tabular-nums"
									>
										{rowIndex + 1}
									</TableHead>
									{Array.from({ length: width }, (_, index) => {
										const column = index + columnOffset;
										const cell = row[column] ?? null;
										const format = formats.get(`${rowIndex}:${column}`);
										const cited =
											located &&
											start &&
											end &&
											rowIndex + 1 >= start.row &&
											rowIndex + 1 <= end.row &&
											column + 1 >= start.column &&
											column + 1 <= end.column;
										return (
											<TableCell
												key={column}
												data-source-start={
													located &&
													rowIndex + 1 === start?.row &&
													column + 1 === start.column
														? ""
														: undefined
												}
												data-source-cell={cited ? "" : undefined}
												style={{
													...(format && sheetCellAppearance(format)),
													position: picturesByCell.has(`${rowIndex}:${column}`)
														? "relative"
														: undefined,
													// The row holds its pictures, so the table's last row cannot cut one off.
													height: picturesByCell
														.get(`${rowIndex}:${column}`)
														?.reduce(
															(tallest, { rowOffset, height }) =>
																Math.max(tallest, rowOffset + height),
															0,
														),
													backgroundColor: cited
														? "var(--color-kumo-tint)"
														: format?.fillColor,
													boxShadow: cited
														? "inset 0 0 0 2px var(--color-kumo-brand)"
														: undefined,
													color: format?.textColor,
													fontSize: format?.fontSize,
													fontWeight: format?.bold ? "bold" : undefined,
													fontStyle: format?.italic ? "italic" : undefined,
													textDecoration:
														[
															format?.underline && "underline",
															format?.strike && "line-through",
														]
															.filter(Boolean)
															.join(" ") || undefined,
													textAlign: format?.horizontalAlign,
													whiteSpace: format?.wrap ? "pre-wrap" : undefined,
												}}
												className={
													typeof cell === "number"
														? "text-right tabular-nums whitespace-nowrap"
														: `max-w-[24rem] whitespace-pre-wrap wrap-anywhere${cell === null ? "" : " min-w-24"}`
												}
											>
												{cell === null && formulas.has(`${rowIndex}:${column}`)
													? `=${formulas.get(`${rowIndex}:${column}`)}`
													: cellText(rowIndex, column)}
												{picturesByCell
													.get(`${rowIndex}:${column}`)
													?.map((picture, index) => (
														<img
															key={index}
															src={picture.src}
															alt={picture.alt || "Spreadsheet picture"}
															style={{
																position: "absolute",
																zIndex: 1,
																pointerEvents: "none",
																maxWidth: "none",
																left: picture.columnOffset,
																top: picture.rowOffset,
																width: picture.width,
																height: picture.height,
															}}
														/>
													))}
											</TableCell>
										);
									})}
								</TableRow>
							);
						})}
					</TableBody>
				</Table>
			)}
			{(rowCount > rows.length || widest > width) && (
				<Text as="p" role="caption" tone="secondary">
					Showing rows {rowOffset + 1}–{rowOffset + rows.length} of {rowCount}
					{widest > width
						? ` and columns ${spreadsheetColumnLabel(columnOffset)} to ${spreadsheetColumnLabel(columnOffset + width - 1)}`
						: ""}
					. {sourceLocator ? "Download the original" : "Make an editable copy"}{" "}
					to see every cell.
				</Text>
			)}
		</div>
	);
}

function wordText(text: string, parts?: OfficeWordPart[], label?: string) {
	if (!parts) return text;
	const runs = parts.filter((part) => part.type === "text");
	const prefix = label ? `${label} ` : "";
	if (
		(
			prefix +
			runs
				.map((run) => run.text)
				.join("")
				.trim()
		).trimEnd() !== text
	)
		return text;
	return [
		prefix,
		...runs.map(({ text, marks }, index) => (
			<span
				key={index}
				style={{
					fontWeight: marks?.includes("bold") ? "bold" : undefined,
					fontStyle: marks?.includes("italic") ? "italic" : undefined,
					color: marks?.find((mark) => mark.startsWith("color:"))?.slice(6),
					backgroundColor: marks
						?.find((mark) => mark.startsWith("highlight:"))
						?.slice(10),
					textDecoration:
						[
							marks?.includes("underline") && "underline",
							marks?.includes("strike") && "line-through",
						]
							.filter(Boolean)
							.join(" ") || undefined,
				}}
			>
				{marks?.includes("superscript") ? (
					<sup>{text}</sup>
				) : marks?.includes("subscript") ? (
					<sub>{text}</sub>
				) : (
					text
				)}
			</span>
		)),
	];
}

function PreviewPicture({ picture }: { picture: OfficePicture }) {
	return (
		<img
			src={picture.src}
			alt={picture.alt ?? "Picture"}
			width={Math.round(picture.width)}
			height={Math.round(picture.height)}
			className="h-auto max-h-[60vh] w-auto max-w-full object-contain"
		/>
	);
}

const pictures = (parts?: OfficeWordPart[]) =>
	parts?.map(
		(part, index) =>
			part.type === "picture" && (
				<PreviewPicture key={index} picture={part.picture} />
			),
	);

export function DocumentPreview({
	blocks,
}: {
	blocks: Extract<OfficeFileContent, { kind: "document" }>["blocks"];
}) {
	if (blocks.length === 0)
		return (
			<Text as="p" role="body" tone="secondary">
				This document has no text.
			</Text>
		);
	const cells = new Map<string, OfficeWordPart[]>();
	blocks.forEach((block, index) => {
		if (block.type === "table")
			for (const cell of block.richCells ?? [])
				cells.set(`${index}:${cell.row}:${cell.column}`, cell.parts);
	});
	return (
		<article className="grid min-w-0 max-w-[52rem] gap-3">
			{blocks.map((block, index) =>
				block.type === "heading" ? (
					<Text
						key={index}
						as={`h${Math.min(6, block.level + 1)}` as "h2"}
						role={block.level === 1 ? "title" : "section"}
						weight="semibold"
					>
						{wordText(block.text, block.parts)}
					</Text>
				) : block.type === "tableOfContents" ? (
					<Text key={index} as="p" role="body" tone="secondary">
						Table of contents
					</Text>
				) : block.type === "paragraph" ? (
					<Fragment key={index}>
						{block.text && (
							<Text as="p" role="body" className="whitespace-pre-wrap">
								{wordText(block.text, block.parts, block.list?.label)}
							</Text>
						)}
						{pictures(block.parts)}
					</Fragment>
				) : (
					<Table
						key={index}
						containerClassName="rounded-lg border border-kumo-line"
					>
						<TableBody>
							{block.rows.map((row, rowIndex) => (
								<TableRow key={rowIndex}>
									{row.map((cell, column) => (
										<TableCell
											key={column}
											className="whitespace-pre-wrap wrap-anywhere"
										>
											{wordText(
												cell,
												cells.get(`${index}:${rowIndex}:${column}`),
											)}
											{pictures(cells.get(`${index}:${rowIndex}:${column}`))}
										</TableCell>
									))}
								</TableRow>
							))}
						</TableBody>
					</Table>
				),
			)}
		</article>
	);
}

export function SlidesPreview({
	content,
}: {
	content: Extract<OfficeFileContent, { kind: "slides" }>;
}) {
	if (content.slides.length === 0)
		return (
			<Text as="p" role="body" tone="secondary">
				This presentation has no slides.
			</Text>
		);
	return (
		<ol className="m-0 grid list-none gap-2 p-0" aria-label="Slides">
			{content.slides.map((slide, index) => {
				const text = [
					...slide.text,
					...(slide.linkedText ?? []).flatMap((box) =>
						slideTextWithoutLinks(box.text).split("\n").filter(Boolean),
					),
				];
				const color = slide.background
					? getContrastColor(slide.background)
					: undefined;
				return (
					<Surface
						key={index}
						render={<li />}
						className={`grid gap-1 p-3${color ? " [&_[data-slot=text]]:text-inherit" : ""}`}
						style={{ backgroundColor: slide.background, color }}
					>
						<Text as="span" role="caption" tone="secondary">
							Slide {index + 1}
						</Text>
						<Text as="h3" role="section" weight="semibold">
							{slide.title || "Untitled slide"}
						</Text>
						{text.length > 0 && (
							<ul className="m-0 grid gap-0.5 pl-5">
								{text.map((line, lineIndex) => (
									<li key={lineIndex}>
										<Text as="span" role="body">
											{line}
										</Text>
									</li>
								))}
							</ul>
						)}
						{slide.tables?.map((rows, tableIndex) => (
							<Table
								key={tableIndex}
								aria-label={`Table ${tableIndex + 1}`}
								className="bg-kumo-base text-kumo-default"
							>
								<TableBody>
									{rows.map((row, rowIndex) => (
										<TableRow key={rowIndex}>
											{row.map((cell, columnIndex) => (
												<TableCell
													key={columnIndex}
													className="whitespace-pre-wrap"
												>
													{cell}
												</TableCell>
											))}
										</TableRow>
									))}
								</TableBody>
							</Table>
						))}
						{slide.charts?.map((chart, chartIndex) => (
							<div
								key={chartIndex}
								className="aspect-[960/500] w-full max-w-[46rem]"
								dangerouslySetInnerHTML={{ __html: slideChartMarkup(chart) }}
							/>
						))}
						{slide.pictures?.map((picture, pictureIndex) => (
							<PreviewPicture key={pictureIndex} picture={picture} />
						))}
						{slide.notes && (
							<Text as="p" role="caption" tone="secondary">
								Speaker notes: {slide.notes}
							</Text>
						)}
					</Surface>
				);
			})}
		</ol>
	);
}
