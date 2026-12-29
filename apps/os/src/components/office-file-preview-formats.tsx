import { useState } from "react";
import {
	officeSheetCellText,
	spreadsheetColumnLabel,
} from "@tedix/api-contract/utils/office-file-blocks";
import type { OfficeFileContent } from "@tedix/api-contract/utils/office-file-read";
import { slideChartMarkup } from "@tedix/api-contract/utils/os-workbook-charts";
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

const PREVIEW_ROWS = 500;
const PREVIEW_COLUMNS = 52;

export function SheetPreview({
	content,
}: {
	content: Extract<OfficeFileContent, { kind: "sheet" }>;
}) {
	const [active, setActive] = useState(0);
	const sheet = content.sheets[active] ?? content.sheets[0]!;
	const rows = sheet.rows.slice(0, PREVIEW_ROWS);
	const widest = sheet.rows.reduce((max, row) => Math.max(max, row.length), 0);
	const width = Math.min(PREVIEW_COLUMNS, Math.max(1, widest));
	const cellText = officeSheetCellText(sheet);
	return (
		<div className="grid min-w-0 gap-2">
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
					scrollLabel={`${sheet.name}, first rows`}
					containerClassName="max-h-[70vh] rounded-lg border border-kumo-line"
				>
					<TableHeader>
						<TableRow>
							<TableHead scope="col" className="w-12 text-right">
								<span className="sr-only">Row</span>
							</TableHead>
							{Array.from({ length: width }, (_, column) => (
								<TableHead key={column} scope="col">
									{spreadsheetColumnLabel(column)}
								</TableHead>
							))}
						</TableRow>
					</TableHeader>
					<TableBody>
						{rows.map((row, rowIndex) => (
							<TableRow key={rowIndex}>
								<TableHead
									scope="row"
									className="text-right text-kumo-subtle tabular-nums"
								>
									{rowIndex + 1}
								</TableHead>
								{Array.from({ length: width }, (_, column) => {
									const cell = row[column] ?? null;
									return (
										<TableCell
											key={column}
											className={
												typeof cell === "number"
													? "text-right tabular-nums whitespace-nowrap"
													: "max-w-[24rem] whitespace-pre-wrap wrap-anywhere"
											}
										>
											{cellText(rowIndex, column)}
										</TableCell>
									);
								})}
							</TableRow>
						))}
					</TableBody>
				</Table>
			)}
			{(sheet.rows.length > rows.length || widest > width) && (
				<Text as="p" role="caption" tone="secondary">
					Showing {rows.length} of {sheet.rows.length} rows
					{widest > width
						? ` and columns A to ${spreadsheetColumnLabel(width - 1)}`
						: ""}
					. Make an editable copy to see every cell.
				</Text>
			)}
		</div>
	);
}

export function DocumentPreview({
	content,
}: {
	content: Extract<OfficeFileContent, { kind: "document" }>;
}) {
	if (content.blocks.length === 0)
		return (
			<Text as="p" role="body" tone="secondary">
				This document has no text.
			</Text>
		);
	return (
		<article className="grid min-w-0 max-w-[52rem] gap-3">
			{content.blocks.map((block, index) =>
				block.type === "heading" ? (
					<Text
						key={index}
						as={`h${Math.min(6, block.level + 1)}` as "h2"}
						role={block.level === 1 ? "title" : "section"}
						weight="semibold"
					>
						{block.text}
					</Text>
				) : block.type === "paragraph" ? (
					<Text key={index} as="p" role="body" className="whitespace-pre-wrap">
						{block.text}
					</Text>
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
											{cell}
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
						{slide.text.length > 0 && (
							<ul className="m-0 grid gap-0.5 pl-5">
								{slide.text.map((line, lineIndex) => (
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
