import { useShareCopy } from "@/components/guest-app-copy";
import { Tabs, TabsList, TabsTrigger } from "@/components/kumo/tabs";
import "./output-views.css";
import { CaretDown, CaretUp, Table } from "@phosphor-icons/react";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Empty } from "@/components/kumo/empty";
import { SearchInput } from "@/components/kumo/search-input";
import {
	chartData,
	chartSvg,
} from "@tedix/api-contract/utils/os-workbook-charts";
import { activeWorkbookSheet } from "@tedix/api-contract/utils/workbook-literals";
import { checkColumnDate } from "@tedix/api-contract/utils/workbook-dates";
import { columnLabel, type ViewSort, viewRowOrder } from "@/lib/sheet-grid";
import { frozenCellStyle } from "@/lib/workbook-rows-columns";
import { sortHasHeaders } from "@/lib/workbook-sort-fill";
import {
	DEFAULT_ROW_HEIGHT,
	HEADER_HEIGHT,
	ROW_HEADER_WIDTH,
} from "@/lib/workbook-structure";
import { osSpreadsheetLocale } from "@/lib/format";
import { evaluateWorkbook } from "@tedix/api-contract/utils/workbook-formulas";
import { invisibleRows } from "@tedix/api-contract/utils/workbook-filter";
import { cellFormats } from "@tedix/api-contract/utils/workbook-color-rules";
import {
	workbookCellLink,
	workbookLinkLocation,
} from "@tedix/api-contract/utils/workbook-links";
import { formatWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";
import {
	sheetCellKind,
	sheetCellPaint,
	SheetColumnHeading,
} from "./sheet-read-cells";

export { sheetCellKind, sheetCellPaint, SheetColumnHeading };

/** Rows above which the read view offers a filter box. */
const FILTER_FROM_ROWS = 8;
/**
 * This read view draws every row and column it shows, so it shows a bounded
 * part of a very large sheet; filtering and sorting still cover every row.
 * The editor draws only what is in view and has no such bound.
 */
const READ_VIEW_ROWS = 2_000;
const READ_VIEW_COLUMNS = 128;
const PREVIEW_ROWS = 100;
const PREVIEW_COLUMNS = 32;

function isEmptySheet(sheet: OsWorkbookSheet) {
	return sheet.rows.every((row) =>
		row.every((cell) => !cell?.input && !workbookCellLink(cell)),
	);
}

/** A heading row stays on top while rows are filtered, sorted or scrolled. */
function withHeadingPinned(sheet: OsWorkbookSheet): OsWorkbookSheet {
	if (sheet.frozenRows || invisibleRows(sheet).has(0)) return sheet;
	const headed = sheet.filter
		? sheet.filter.row === 0
		: sortHasHeaders(sheet, {
				rowStart: 0,
				rowEnd: sheet.rows.length - 1,
				columnStart: 0,
				columnEnd: sheet.columns.length - 1,
			});
	return headed ? { ...sheet, frozenRows: 1 } : sheet;
}

/**
 * The committed revision of a sheet. Read-only, but not inert: headers stay put
 * while the grid scrolls, columns sort and rows filter as view state, and
 * numbers read as numbers (right-aligned, tabular, in the workbook's currency
 * and locale). Nothing here writes to the workbook.
 */
export function WorkbookView({
	content,
	changedCells,
	cellLocation,
	openingPreview = false,
}: {
	content: Extract<OsOutputContent, { kind: "sheet" }>;
	changedCells?: ReadonlyMap<string, ReadonlySet<string>>;
	cellLocation?: string;
	openingPreview?: boolean;
}) {
	const { t, shared } = useShareCopy();
	// Evaluate formulas once per content, not on every tab click.
	const workbook = useMemo(() => {
		const evaluated = evaluateWorkbook(content.workbook);
		return { ...evaluated, sheets: evaluated.sheets.map(withHeadingPinned) };
	}, [content]);
	const [jump, setJump] = useState<string>();
	const [tab, matchedRow, matchedColumn] =
		(jump ?? cellLocation)?.split(":").map(Number) ?? [];
	const matchedSheet = tab === undefined ? undefined : workbook.sheets[tab];
	const [activeSheetId, setActiveSheetId] = useState(
		matchedSheet?.id ?? workbook.activeSheetId,
	);
	const matchedCell = useRef<HTMLTableCellElement>(null);
	const grid = useRef<HTMLDivElement>(null);
	const [clippedValues, setClippedValues] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const [reading, setReading] = useState<{ address: string; value: string }>();
	const [readerOpen, setReaderOpen] = useState(false);
	useEffect(() => {
		matchedCell.current?.focus();
	}, [cellLocation, jump, activeSheetId]);
	const [sort, setSort] = useState<ViewSort | null>(null);
	const [query, setQuery] = useState("");
	const [rowPage, setRowPage] = useState(
		Math.floor((matchedRow ?? 0) / READ_VIEW_ROWS),
	);
	const [columnPage, setColumnPage] = useState(
		Math.floor((matchedColumn ?? 0) / READ_VIEW_COLUMNS),
	);
	const activeSheet =
		workbook.sheets.find(
			(candidate) => !candidate.hidden && candidate.id === activeSheetId,
		) ?? activeWorkbookSheet(workbook);
	const sheet =
		rowPage || columnPage
			? {
					...activeSheet,
					frozenRows: rowPage ? 0 : activeSheet.frozenRows,
					frozenColumns: columnPage ? 0 : activeSheet.frozenColumns,
				}
			: activeSheet;
	const marks = changedCells?.get(sheet.id);
	const formatOf = cellFormats(sheet);
	const context = {
		locale: workbook.locale ?? osSpreadsheetLocale(),
		currency: workbook.currency,
	};
	const display = (row: number, column: number) =>
		formatWorkbookNumber(
			sheet.rows[row]?.[column] ?? null,
			context,
			Boolean(sheet.pivot),
		);
	const hiddenRows = invisibleRows(activeSheet);
	const hiddenColumns = new Set(sheet.hiddenColumns);
	const order = viewRowOrder(activeSheet, { sort, query, display }).filter(
		(row) => !hiddenRows.has(row),
	);
	const visibleColumns = sheet.columns
		.map((column, index) => ({ column, index }))
		.filter(({ index }) => !hiddenColumns.has(index));
	// The inert copy only needs a few screens of cells while the editor starts.
	const preview = openingPreview || Boolean(changedCells);
	const rowLimit = preview ? PREVIEW_ROWS : READ_VIEW_ROWS;
	const columnLimit = preview ? PREVIEW_COLUMNS : READ_VIEW_COLUMNS;
	const rowStart = Math.min(
		rowPage * rowLimit,
		Math.max(0, Math.ceil(order.length / rowLimit) - 1) * rowLimit,
	);
	const columnStart = Math.min(
		columnPage * columnLimit,
		Math.max(0, Math.ceil(visibleColumns.length / columnLimit) - 1) *
			columnLimit,
	);
	const drawnOrder = order.slice(rowStart, rowStart + rowLimit);
	const drawnColumns = visibleColumns.slice(
		columnStart,
		columnStart + columnLimit,
	);
	const clipped =
		drawnOrder.length < order.length ||
		drawnColumns.length < visibleColumns.length;
	const empty = !marks?.size && isEmptySheet(sheet);
	// Measure the displayed text after layout, including the workbook's fonts
	// and formatting, so fitting cells keep their ordinary table semantics.
	useEffect(() => {
		const region = grid.current;
		if (!region || openingPreview) return;
		const measure = () => {
			const next = new Set<string>();
			for (const cell of region.querySelectorAll<HTMLElement>(
				"[data-cell-value]",
			)) {
				const value =
					cell.querySelector<HTMLElement>(".sheet-cell-read") ?? cell;
				const key = cell.dataset.cellValue;
				if (key && value.scrollWidth > value.clientWidth) next.add(key);
			}
			setClippedValues((current) =>
				current.size === next.size && [...next].every((key) => current.has(key))
					? current
					: next,
			);
		};
		measure();
		const observer =
			typeof ResizeObserver === "undefined"
				? null
				: new ResizeObserver(measure);
		observer?.observe(region);
		document.fonts?.addEventListener("loadingdone", measure);
		return () => {
			observer?.disconnect();
			document.fonts?.removeEventListener("loadingdone", measure);
		};
	}, [
		activeSheet,
		sort,
		query,
		rowStart,
		columnStart,
		rowLimit,
		columnLimit,
		openingPreview,
	]);
	const filterable = sheet.rows.length > FILTER_FROM_ROWS;
	const filtered = query.trim() !== "";
	const bodyRows =
		sheet.rows.length - Math.min(activeSheet.frozenRows, sheet.rows.length);
	const shownRows = order.length - (sheet.rows.length - bodyRows);

	const openSheet = (id: string) => {
		setActiveSheetId(id);
		setSort(null);
		setQuery("");
		setRowPage(0);
		setColumnPage(0);
	};
	const linkVisibility = new Map<string, Set<number>>([
		[activeSheet.id, hiddenRows],
	]);
	const linkedCell = (target: string) => {
		const location = workbookLinkLocation(target);
		if (!location) return;
		const index = location.name
			? workbook.sheets.findIndex(
					(entry) => entry.name.toLowerCase() === location.name?.toLowerCase(),
				)
			: workbook.sheets.indexOf(activeSheet);
		const destination = workbook.sheets[index];
		if (
			!destination ||
			destination.hidden ||
			destination.hiddenColumns?.includes(location.column) ||
			location.row >= destination.rows.length ||
			location.column >= destination.columns.length
		)
			return;
		const hidden =
			linkVisibility.get(destination.id) ?? invisibleRows(destination);
		linkVisibility.set(destination.id, hidden);
		if (hidden.has(location.row)) return;
		return {
			...location,
			index,
			sheetId: destination.id,
			hidden,
			hiddenColumns: destination.hiddenColumns ?? [],
		};
	};
	const cycleSort = (column: number) =>
		setSort((current) =>
			current?.column !== column
				? { column, direction: "ascending" }
				: current.direction === "ascending"
					? { column, direction: "descending" }
					: null,
		);

	const charts = useMemo(
		() =>
			activeSheet.charts?.map((chart) => ({
				chart,
				svg: chartSvg(chart, chartData(activeSheet, chart)),
			})),
		[activeSheet],
	);

	return (
		<div className="grid min-w-0 gap-2">
			<div className="sheet-read-desk">
				<div className="sheet-page sheet-read-page" data-sheet-view="">
					{filterable && !empty ? (
						<div className="sheet-read-bar">
							<SearchInput
								aria-label={t("share_filter_rows")}
								placeholder={t("share_filter_rows")}
								value={query}
								onChange={(event) => {
									setQuery(event.target.value);
									setRowPage(0);
								}}
								containerClassName="sheet-read-filter"
							/>
						</div>
					) : null}
					<div
						className="sheet-read-grid"
						ref={grid}
						// The grid scrolls on its own; a keyboard user reaches it as one stop.
						tabIndex={0}
						role="region"
						aria-label={t("share_cells_of", { name: sheet.name })}
					>
						{empty ? (
							<Empty
								appearance="quiet"
								className="sheet-read-empty border-0!"
								icon={
									<Table size={28} aria-hidden className="text-kumo-subtle" />
								}
								title={t("share_sheet_empty")}
								description={
									shared
										? t("share_sheet_empty_hint")
										: "Nothing has been entered on this sheet yet. Open the editor to add rows, or ask in chat to fill it."
								}
							/>
						) : (
							<table
								className="sheet-grid-table border-separate border-spacing-0"
								aria-rowcount={sheet.rows.length + 1}
								aria-colcount={sheet.columns.length + 1}
							>
								<thead>
									<tr style={{ height: HEADER_HEIGHT }}>
										<th
											className="sheet-corner"
											style={{ width: ROW_HEADER_WIDTH }}
										>
											<span className="sr-only">{t("share_row")}</span>
										</th>
										{drawnColumns.map(({ column, index: columnIndex }) => {
											const sorted =
												sort?.column === columnIndex
													? sort.direction
													: undefined;
											return (
												<th
													key={column.id}
													scope="col"
													aria-sort={sorted ?? "none"}
													className="sheet-column-header"
													data-sorted={sorted}
													style={{
														...frozenCellStyle(
															sheet,
															sheet.rows.length,
															columnIndex,
															hiddenRows,
															hiddenColumns,
														),
														width: column.width,
														minWidth: column.width,
														maxWidth: column.width,
													}}
												>
													<Button
														variant="ghost"
														size="xs"
														className="sheet-column-sort"
														title={t("share_sort_by", { name: column.label })}
														onClick={() => cycleSort(columnIndex)}
													>
														<SheetColumnHeading
															index={columnIndex}
															label={column.label}
														/>
														{sorted === "ascending" ? (
															<CaretUp size={11} aria-hidden />
														) : sorted === "descending" ? (
															<CaretDown size={11} aria-hidden />
														) : null}
													</Button>
												</th>
											);
										})}
									</tr>
								</thead>
								<tbody>
									{drawnOrder.map((rowIndex) => {
										const row = sheet.rows[rowIndex] ?? [];
										return (
											<tr
												key={`row-${rowIndex}`}
												aria-rowindex={rowIndex + 2}
												style={{
													height:
														sheet.rowHeights?.[rowIndex] ?? DEFAULT_ROW_HEIGHT,
												}}
											>
												<th
													scope="row"
													className="sheet-row-header"
													style={{
														top: frozenCellStyle(
															sheet,
															rowIndex,
															sheet.columns.length,
															hiddenRows,
															hiddenColumns,
														).top,
														zIndex: rowIndex < sheet.frozenRows ? 4 : 3,
													}}
												>
													{rowIndex + 1}
												</th>
												{drawnColumns.map(({ column, index: columnIndex }) => {
													const cell = row[columnIndex] ?? null;
													const target = workbookCellLink(cell);
													const internal = target && linkedCell(target);
													const value =
														display(rowIndex, columnIndex) || target;
													const date = checkColumnDate(
														sheet,
														rowIndex,
														columnIndex,
														cell,
													);
													const warning =
														date?.kind === "ambiguous"
															? "Ambiguous date"
															: date?.kind === "invalid"
																? "Invalid date"
																: undefined;
													const matched =
														matchedSheet?.id === sheet.id &&
														rowIndex === matchedRow &&
														columnIndex === matchedColumn;
													const changed = marks?.has(
														`${rowIndex}:${columnIndex}`,
													);
													const address = `${columnLabel(columnIndex)}${rowIndex + 1}`;
													const valueKey = `${sheet.id}:${address}`;
													return (
														<td
															key={column.id}
															className="sheet-cell"
															data-cell-value={
																value && !target ? valueKey : undefined
															}
															ref={matched ? matchedCell : undefined}
															tabIndex={matched ? -1 : undefined}
															aria-current={matched || undefined}
															title={warning}
															data-staged-change={changed ? "" : undefined}
															data-kind={sheetCellKind(cell)}
															data-wrap={cell?.format?.wrap ? "" : undefined}
															data-frozen-row={
																rowIndex < sheet.frozenRows ? "" : undefined
															}
															style={{
																...frozenCellStyle(
																	sheet,
																	rowIndex,
																	columnIndex,
																	hiddenRows,
																	hiddenColumns,
																),
																width: column.width,
																minWidth: column.width,
																maxWidth: column.width,
																...sheetCellPaint(
																	cell,
																	formatOf(cell, rowIndex, columnIndex),
																),
															}}
														>
															{changed ? (
																<span className="sr-only">
																	{t("share_changed_cell")}{" "}
																</span>
															) : null}
															{warning && (
																<>
																	<span aria-hidden="true">⚠ </span>
																	<span className="sr-only">{warning}: </span>
																</>
															)}
															{internal ? (
																<Button
																	variant="ghost"
																	className="h-auto p-0 [font:inherit]! text-kumo-link underline"
																	aria-label={String(value)}
																	title={target}
																	onClick={() => {
																		openSheet(internal.sheetId);
																		setRowPage(
																			Math.floor(
																				(internal.row -
																					[...internal.hidden].filter(
																						(row) => row < internal.row,
																					).length) /
																					rowLimit,
																			),
																		);
																		setColumnPage(
																			Math.floor(
																				(internal.column -
																					internal.hiddenColumns.filter(
																						(column) =>
																							column < internal.column,
																					).length) /
																					columnLimit,
																			),
																		);
																		setJump(
																			`${internal.index}:${internal.row}:${internal.column}`,
																		);
																	}}
																>
																	{value}
																</Button>
															) : target && !workbookLinkLocation(target) ? (
																<a
																	className="text-kumo-link underline"
																	href={target}
																	title={target}
																	target={
																		/^mailto:/i.test(target)
																			? undefined
																			: "_blank"
																	}
																	rel="noopener noreferrer"
																>
																	{value}
																</a>
															) : value && clippedValues.has(valueKey) ? (
																<Button
																	variant="ghost"
																	multiline
																	className="sheet-cell-read"
																	aria-haspopup="dialog"
																	aria-label={t("share_cell_read", {
																		address,
																		value,
																	})}
																	onClick={() => {
																		setReading({ address, value });
																		setReaderOpen(true);
																	}}
																>
																	{value}
																</Button>
															) : (
																value
															)}
														</td>
													);
												})}
											</tr>
										);
									})}
								</tbody>
							</table>
						)}
						{filtered && shownRows === 0 ? (
							<p className="sheet-read-no-match type-tedix-label">
								{t("share_no_match", { query: query.trim() })}
							</p>
						) : null}
					</div>
					{/* Tabs live INSIDE the page, as they do in the editor: the grid
					    scrolls beneath them and the page stays one object. */}
					<div className="sheet-footer">
						<Tabs
							value={sheet.id}
							onValueChange={(id) => openSheet(id)}
							className="sheet-tab-strip"
						>
							<TabsList
								aria-label={t("share_workbook_sheets")}
								variant="filter"
							>
								{workbook.sheets
									.filter((candidate) => !candidate.hidden)
									.map((candidate) => (
										<TabsTrigger
											key={candidate.id}
											value={candidate.id}
											className="sheet-tab"
										>
											{candidate.name}
										</TabsTrigger>
									))}
							</TabsList>
						</Tabs>
						<span className="sheet-status type-tedix-label" aria-live="polite">
							{empty
								? t("share_empty")
								: filtered
									? t("share_rows_filtered", {
											shown: shownRows,
											total: bodyRows,
										})
									: `${t(sheet.rows.length === 1 ? "share_rows_one" : "share_rows_other", { count: sheet.rows.length })} · ${t(sheet.columns.length === 1 ? "share_columns_one" : "share_columns_other", { count: sheet.columns.length })}`}
							{clipped && !changedCells && !cellLocation && !jump
								? ` · ${t("share_clipped", { rows: drawnOrder.length, columns: drawnColumns.length })}`
								: ""}
						</span>
					</div>
					{(changedCells || cellLocation || jump) && !empty && clipped ? (
						<div className="flex flex-wrap gap-2 p-2">
							{order.length > rowLimit ? (
								<>
									<Button
										size="xs"
										variant="outline"
										disabled={rowStart === 0}
										onClick={() => setRowPage(rowStart / rowLimit - 1)}
									>
										{t("share_rows_previous")}
									</Button>
									<Button
										size="xs"
										variant="outline"
										disabled={rowStart + rowLimit >= order.length}
										onClick={() => setRowPage(rowStart / rowLimit + 1)}
									>
										{t("share_rows_next")}
									</Button>
								</>
							) : null}
							{sheet.columns.length > columnLimit ? (
								<>
									<Button
										size="xs"
										variant="outline"
										disabled={columnStart === 0}
										onClick={() => setColumnPage(columnStart / columnLimit - 1)}
									>
										{t("share_columns_previous")}
									</Button>
									<Button
										size="xs"
										variant="outline"
										disabled={
											columnStart + columnLimit >= visibleColumns.length
										}
										onClick={() => setColumnPage(columnStart / columnLimit + 1)}
									>
										{t("share_columns_next")}
									</Button>
								</>
							) : null}
						</div>
					) : null}
				</div>
				{charts?.length ? (
					<div className="mt-3 flex flex-wrap gap-3">
						{charts.map(({ chart, svg }) => (
							<figure
								key={chart.id}
								className="m-0 min-w-0 max-w-full rounded-lg border border-kumo-line bg-kumo-base p-3"
								style={{ width: chart.width }}
							>
								<figcaption className="mb-2 wrap-anywhere type-tedix-label">
									{chart.title || chart.range}
								</figcaption>
								<div
									className="[&>svg]:block [&>svg]:w-full"
									dangerouslySetInnerHTML={{ __html: svg }}
								/>
							</figure>
						))}
					</div>
				) : null}
			</div>
			<Dialog open={readerOpen} onOpenChange={setReaderOpen}>
				<DialogContent size="sm">
					<DialogHeader>
						<DialogTitle>
							{t("share_cell_text", { address: reading?.address ?? "" })}
						</DialogTitle>
					</DialogHeader>
					<p className="m-0 whitespace-pre-wrap wrap-anywhere select-text type-tedix-body">
						{reading?.value}
					</p>
				</DialogContent>
			</Dialog>
		</div>
	);
}
