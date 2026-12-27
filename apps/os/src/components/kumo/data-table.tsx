"use client";

import { CaretDown, CaretUp, DotsThree } from "@phosphor-icons/react";
import * as React from "react";
import { LoadError } from "./alert";

import { Button } from "./button";
import { Checkbox } from "./checkbox";
import { cn } from "./cn";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuTrigger,
} from "./dropdown-menu";
import { Empty } from "./empty";
import { Collection } from "./page";
import { Skeleton } from "./skeleton";
import {
	Table,
	TableBody,
	TableCaption,
	TableCell,
	TableFooter,
	TableHead,
	TableHeader,
	TableRow,
} from "./table";

export interface TableColumn<T = Record<string, unknown>> {
	header: React.ReactNode;
	accessor: keyof T | ((row: T, index: number) => React.ReactNode);
	headerClassName?: string;
	cellClassName?: string;
	width?: string;
	align?: "left" | "center" | "right";
	sticky?: "left" | "right";
	/** Makes the header a sort control; the value is passed to `onSortChange`. */
	sortKey?: string;
}

export type DataTableSort = {
	key: string;
	direction: "asc" | "desc";
};

interface DataTableSelection<T> {
	getRowId: (row: T) => string;
	rowLabel: (row: T) => string;
	/** Actions receive only selected rows from the current data. */
	actions: (rows: readonly T[]) => React.ReactNode;
}

export interface DataTableProps<T = Record<string, unknown>> extends Omit<
	React.ComponentProps<"div">,
	"children"
> {
	data: Array<T>;
	columns: Array<TableColumn<T>>;
	rowKey?: keyof T | ((row: T, index: number) => string | number);
	caption?: React.ReactNode;
	footer?: React.ReactNode;
	isLoading?: boolean;
	loadingRows?: number;
	error?: string | null;
	onRetry?: () => void;
	isEmpty?: boolean;
	emptyTitle?: string;
	emptyMessage?: string;
	emptyIcon?: React.ReactNode;
	errorTitle?: string;
	tableClassName?: string;
	scrollLabel?: string;
	rowClassName?: string | ((row: T, index: number) => string);
	/** Extra attributes for one table row, such as a keyboard highlight. */
	rowProps?: (row: T, index: number) => React.ComponentProps<"tr">;
	/** The current sort; headers with a `sortKey` show it and toggle it. */
	sort?: DataTableSort;
	onSortChange?: (sort: DataTableSort) => void;
	/**
	 * Items for the row's '⋯' menu (`DropdownMenuItem`s). Adds a trailing
	 * actions column; return null for a row without actions.
	 */
	rowActions?: (row: T, index: number) => React.ReactNode;
	/** Accessible name of a row's '⋯' button, such as "Actions for Reddit Scout". */
	rowActionsLabel?: (row: T, index: number) => string;
	/** Opt in to selecting rows for a bulk action. Use stable row IDs. */
	selection?: DataTableSelection<T>;
	/**
	 * The row as one `<li>` of a `Collection`. When set, phones (below `md`)
	 * show the collection instead of the table, with the same rows and actions.
	 * Place the supplied selection control outside any links or buttons.
	 */
	collectionItem?: (
		row: T,
		index: number,
		selectRow: React.ReactNode,
	) => React.ReactNode;
	/** Accessible name of the phone collection. */
	collectionLabel?: string;
}

function alignClass(align?: "left" | "center" | "right") {
	if (align === "center") return "text-center";
	if (align === "right") return "text-right";
	return "text-left";
}

function cellValue<T>(
	row: T,
	accessor: keyof T | ((row: T, index: number) => React.ReactNode),
	index: number,
): React.ReactNode {
	if (typeof accessor === "function") return accessor(row, index);
	const value = row[accessor];
	if (value === null || value === undefined) return "";
	if (typeof value === "string" || typeof value === "number") return value;
	if (React.isValidElement(value)) return value;
	return String(value);
}

function rowKey<T>(
	row: T,
	index: number,
	key?: keyof T | ((row: T, index: number) => string | number),
) {
	if (!key) return index;
	if (typeof key === "function") return key(row, index);
	const value = row[key];
	return typeof value === "string" || typeof value === "number" ? value : index;
}

function nextSort(key: string, sort: DataTableSort | undefined): DataTableSort {
	if (sort?.key !== key) return { key, direction: "asc" };
	return { key, direction: sort.direction === "asc" ? "desc" : "asc" };
}

function Header<T>({
	columns,
	sort,
	onSortChange,
	hasActions,
	selectionControl,
}: {
	columns: Array<TableColumn<T>>;
	sort?: DataTableSort;
	onSortChange?: (sort: DataTableSort) => void;
	hasActions: boolean;
	selectionControl: React.ReactNode;
}) {
	return (
		<TableHeader variant="compact">
			<TableRow>
				{selectionControl ? (
					<TableHead scope="col" className="w-10">
						{selectionControl}
					</TableHead>
				) : null}
				{columns.map((column, index) => {
					const sortable = Boolean(column.sortKey && onSortChange);
					const active = sortable && sort?.key === column.sortKey;
					return (
						<TableHead
							key={index}
							className={cn(alignClass(column.align), column.headerClassName)}
							scope="col"
							sticky={column.sticky}
							style={column.width ? { width: column.width } : undefined}
							aria-sort={
								active
									? sort?.direction === "asc"
										? "ascending"
										: "descending"
									: undefined
							}
						>
							{sortable && column.sortKey ? (
								<button
									type="button"
									data-slot="data-table-sort"
									className={cn(
										"-mx-1 inline-flex items-center gap-1 rounded-md px-1 hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus",
										active && "text-kumo-default",
									)}
									onClick={() =>
										onSortChange?.(nextSort(column.sortKey ?? "", sort))
									}
								>
									{column.header}
									{active && sort?.direction === "desc" ? (
										<CaretDown size={12} aria-hidden />
									) : (
										<CaretUp
											size={12}
											aria-hidden
											className={active ? undefined : "opacity-0"}
										/>
									)}
								</button>
							) : (
								column.header
							)}
						</TableHead>
					);
				})}
				{hasActions ? (
					<TableHead scope="col" className="w-12">
						<span className="sr-only">Actions</span>
					</TableHead>
				) : null}
			</TableRow>
		</TableHeader>
	);
}

/** The '⋯' button and menu for one row or page. */
export function RowActionsMenu({
	label,
	children,
	size = "icon-sm",
}: {
	label: string;
	children: React.ReactNode;
	/** `icon` beside standard page actions; rows keep the compact default. */
	size?: "icon" | "icon-sm";
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button aria-label={label} title={label} size={size} variant="ghost">
						<DotsThree size={16} weight="bold" />
					</Button>
				}
			/>
			<DropdownMenuContent align="end">{children}</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function DataTable<T extends Record<string, unknown>>({
	data,
	columns,
	rowKey: rowKeyProp,
	caption,
	footer,
	isLoading = false,
	loadingRows = 5,
	error,
	onRetry,
	isEmpty,
	emptyTitle = "No data",
	emptyMessage = "No items to display.",
	emptyIcon,
	errorTitle = "Error loading data",
	className,
	tableClassName,
	scrollLabel = "Data table",
	rowClassName,
	rowProps,
	sort,
	onSortChange,
	rowActions,
	rowActionsLabel,
	selection,
	collectionItem,
	collectionLabel,
	...containerProps
}: DataTableProps<T>) {
	const [selected, setSelected] = React.useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const selectedRows = selection
		? data.filter((row) => selected.has(selection.getRowId(row)))
		: [];
	const allSelected = data.length > 0 && selectedRows.length === data.length;
	const selectAll = selection ? (
		<Checkbox
			aria-label="Select all rows on this page"
			checked={allSelected}
			indeterminate={selectedRows.length > 0 && !allSelected}
			disabled={isLoading || isEmpty || data.length === 0}
			onCheckedChange={(checked) =>
				setSelected(new Set(checked ? data.map(selection.getRowId) : []))
			}
		/>
	) : null;
	const selectRow = (row: T) => {
		if (!selection) return null;
		const id = selection.getRowId(row);
		return (
			<Checkbox
				aria-label={`Select ${selection.rowLabel(row)}`}
				checked={selected.has(id)}
				onCheckedChange={(checked) =>
					setSelected((current) => {
						const next = new Set(current);
						if (checked) next.add(id);
						else next.delete(id);
						return next;
					})
				}
			/>
		);
	};
	const hasActions = Boolean(rowActions);
	const columnCount = columns.length + Number(hasActions) + Number(!!selection);
	const header = (
		<Header
			columns={columns}
			sort={sort}
			onSortChange={onSortChange}
			hasActions={hasActions}
			selectionControl={selectAll}
		/>
	);
	if (isLoading) {
		return (
			<div
				data-slot="data-table"
				data-state="loading"
				className={cn("relative w-full min-w-0", className)}
				aria-busy="true"
				aria-live="polite"
				{...containerProps}
			>
				<Table className={tableClassName} scrollLabel={scrollLabel}>
					{header}
					<TableBody>
						{Array.from({ length: loadingRows }).map((_, rowIndex) => (
							<TableRow key={`skeleton-row-${rowIndex}`}>
								{selection ? <TableCell /> : null}
								{columns.map((column, columnIndex) => (
									<TableCell
										key={`skeleton-cell-${rowIndex}-${columnIndex}`}
										className={cn(
											alignClass(column.align),
											column.cellClassName,
										)}
										sticky={column.sticky}
									>
										<Skeleton className="h-4 w-3/4" />
									</TableCell>
								))}
								{hasActions ? <TableCell /> : null}
							</TableRow>
						))}
					</TableBody>
				</Table>
			</div>
		);
	}

	if (error) {
		return (
			<div
				data-slot="data-table"
				data-state="error"
				className={cn("relative w-full min-w-0", className)}
				{...containerProps}
			>
				<LoadError title={errorTitle} onRetry={onRetry} error={error} />
			</div>
		);
	}

	if (isEmpty || data.length === 0) {
		return (
			<div
				data-slot="data-table"
				data-state="empty"
				className={cn("relative w-full min-w-0", className)}
				{...containerProps}
			>
				<Table className={tableClassName} scrollLabel={scrollLabel}>
					{header}
					<TableBody>
						<TableRow className="hover:bg-transparent">
							<TableCell colSpan={columnCount} className="h-48 text-center">
								<Empty
									appearance="quiet"
									icon={emptyIcon}
									title={emptyTitle}
									description={emptyMessage}
									className="border-0 bg-transparent py-6"
								/>
							</TableCell>
						</TableRow>
					</TableBody>
				</Table>
			</div>
		);
	}

	return (
		<div
			data-slot="data-table"
			data-state="data"
			className={cn("relative w-full min-w-0", className)}
			{...containerProps}
		>
			{selection && collectionItem ? (
				<label className="flex items-center gap-2 px-3 py-2 type-tedix-control md:hidden">
					{selectAll}
					Select all on this page
				</label>
			) : null}
			{selection && selectedRows.length > 0 ? (
				<div
					data-slot="data-table-bulk-bar"
					role="group"
					aria-label="Bulk actions"
					className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-kumo-line bg-kumo-tint px-3 py-2"
				>
					<span role="status" className="type-tedix-caption">
						{selectedRows.length} selected
					</span>
					{selection.actions(selectedRows)}
					<Button
						size="sm"
						variant="ghost"
						className="ms-auto"
						onClick={() => setSelected(new Set())}
					>
						Clear selection
					</Button>
				</div>
			) : null}
			{collectionItem ? (
				<Collection
					aria-label={collectionLabel ?? scrollLabel}
					className="md:hidden"
				>
					{data.map((row, index) => (
						<React.Fragment
							key={selection?.getRowId(row) ?? rowKey(row, index, rowKeyProp)}
						>
							{collectionItem(row, index, selectRow(row))}
						</React.Fragment>
					))}
				</Collection>
			) : null}
			<Table
				className={tableClassName}
				containerClassName={collectionItem ? "max-md:hidden" : undefined}
				scrollLabel={scrollLabel}
			>
				{caption ? <TableCaption>{caption}</TableCaption> : null}
				{header}
				<TableBody>
					{data.map((row, index) => {
						const rowClasses =
							typeof rowClassName === "function"
								? rowClassName(row, index)
								: rowClassName;
						const extra = rowProps?.(row, index);
						return (
							<TableRow
								key={selection?.getRowId(row) ?? rowKey(row, index, rowKeyProp)}
								{...extra}
								className={cn(rowClasses, extra?.className)}
							>
								{selection ? (
									<TableCell className="w-10">{selectRow(row)}</TableCell>
								) : null}
								{columns.map((column, columnIndex) => (
									<TableCell
										key={columnIndex}
										className={cn(
											alignClass(column.align),
											column.cellClassName,
										)}
										sticky={column.sticky}
									>
										{cellValue(row, column.accessor, index)}
									</TableCell>
								))}
								{rowActions ? (
									<TableCell className="w-12 text-right">
										{(() => {
											const items = rowActions(row, index);
											return items ? (
												<RowActionsMenu
													label={rowActionsLabel?.(row, index) ?? "Row actions"}
												>
													{items}
												</RowActionsMenu>
											) : null;
										})()}
									</TableCell>
								) : null}
							</TableRow>
						);
					})}
				</TableBody>
				{footer ? (
					<TableFooter>
						{typeof footer === "string" ? (
							<TableRow>
								<TableCell colSpan={columnCount}>{footer}</TableCell>
							</TableRow>
						) : (
							footer
						)}
					</TableFooter>
				) : null}
			</Table>
		</div>
	);
}
