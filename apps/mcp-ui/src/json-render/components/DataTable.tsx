import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@tedix/widget-ui/table";
import { useEffect, useRef, useState } from "react";
import { formatCell } from "./data-table-cells";
import { type DataTableColumn, normalizeColumns } from "./data-table-columns";
import { getNestedValue, sortRows } from "./data-table-sort";

interface DataTableProps {
	columns?: DataTableColumn[] | null;
	data?: Record<string, unknown>[] | null;
	pageSize?: number | null;
	striped?: boolean | null;
	compact?: boolean | null;
}

export function DataTableComponent({
	columns,
	data,
	pageSize,
	striped,
	compact,
}: DataTableProps) {
	const [page, setPage] = useState(0);
	const [sortField, setSortField] = useState<string | null>(null);
	const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
	const [overflows, setOverflows] = useState(false);
	const scrollportRef = useRef<HTMLDivElement>(null);
	const tableRef = useRef<HTMLTableElement>(null);

	useEffect(() => {
		const scrollport = scrollportRef.current;
		const table = tableRef.current;
		if (!scrollport || !table) return;
		const updateOverflow = () => {
			setOverflows(scrollport.scrollWidth > scrollport.clientWidth);
		};
		const observer = new ResizeObserver(updateOverflow);
		observer.observe(scrollport);
		observer.observe(table);
		updateOverflow();
		return () => observer.disconnect();
	}, []);

	const rows = Array.isArray(data) ? data.filter(isRecord) : [];
	const safeColumns = normalizeColumns(columns, rows);

	const sortedData = sortRows(rows, sortField, sortDir);

	// Paginate
	const effectivePageSize =
		typeof pageSize === "number" && pageSize > 0 ? pageSize : 25;
	const totalPages = Math.ceil(sortedData.length / effectivePageSize);
	// An update can remove the chosen page, so show the last page that exists.
	const currentPage = Math.min(page, Math.max(totalPages - 1, 0));
	const pagedData = sortedData.slice(
		currentPage * effectivePageSize,
		(currentPage + 1) * effectivePageSize,
	);

	const handleSort = (field: string) => {
		if (sortField === field) {
			setSortDir((d) => (d === "asc" ? "desc" : "asc"));
		} else {
			setSortField(field);
			setSortDir("asc");
		}
	};

	const alignClass = (align?: string | null) => {
		if (align === "center") return "text-center";
		if (align === "right") return "text-right";
		return "text-left";
	};

	return (
		<div className="w-full min-w-0 max-w-full space-y-2">
			<Table
				ref={tableRef}
				className="min-w-[36rem]"
				containerProps={{
					ref: scrollportRef,
					className: "overscroll-x-contain rounded-md border bg-background/85",
					role: overflows ? "region" : undefined,
					"aria-label": overflows ? "Scrollable table" : undefined,
					tabIndex: overflows ? 0 : undefined,
				}}
			>
				<TableHeader>
					<TableRow>
						{safeColumns.map((col) => (
							<TableHead
								key={col.field}
								className={`${alignClass(col.align)} ${col.sortable ? "cursor-pointer select-none hover:bg-muted/50" : ""}`}
								style={col.width ? { width: col.width } : undefined}
								onClick={col.sortable ? () => handleSort(col.field) : undefined}
							>
								{col.header}
								{sortField === col.field && (
									<span className="ml-1">{sortDir === "asc" ? "↑" : "↓"}</span>
								)}
							</TableHead>
						))}
					</TableRow>
				</TableHeader>
				<TableBody>
					{pagedData.map((row, rowIdx) => (
						<TableRow
							key={rowIdx}
							className={striped && rowIdx % 2 === 1 ? "bg-muted/30" : ""}
						>
							{safeColumns.map((col) => (
								<TableCell
									key={col.field}
									className={`${alignClass(col.align)} ${compact ? "py-1.5" : ""} align-middle`}
								>
									{formatCell(getNestedValue(row, col.field), col)}
								</TableCell>
							))}
						</TableRow>
					))}
					{pagedData.length === 0 && (
						<TableRow>
							<TableCell
								colSpan={Math.max(safeColumns.length, 1)}
								className="py-8 text-center text-muted-foreground"
							>
								No data
							</TableCell>
						</TableRow>
					)}
				</TableBody>
			</Table>
			{overflows && (
				<p className="text-muted-foreground text-xs">
					Scroll horizontally to see more columns.
				</p>
			)}
			{totalPages > 1 && (
				<div className="flex items-center justify-between text-muted-foreground text-sm">
					<span>
						Page {currentPage + 1} of {totalPages} ({sortedData.length} rows)
					</span>
					<div className="flex gap-1">
						<button
							type="button"
							className="rounded px-2 py-1 hover:bg-muted disabled:opacity-50"
							disabled={currentPage === 0}
							onClick={() => setPage(currentPage - 1)}
						>
							← Prev
						</button>
						<button
							type="button"
							className="rounded px-2 py-1 hover:bg-muted disabled:opacity-50"
							disabled={currentPage >= totalPages - 1}
							onClick={() => setPage(currentPage + 1)}
						>
							Next →
						</button>
					</div>
				</div>
			)}
		</div>
	);
}
