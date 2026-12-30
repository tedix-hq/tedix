import type { OsWorkbookCell } from "@tedix/api-contract/schemas/os-output-workbook";
import { isErrorValue } from "@tedix/api-contract/utils/workbook-filter";
import { columnLabel } from "@/lib/sheet-grid";

/** Inline paint for a cell's own format; the grid's CSS owns everything else. */
export function sheetCellPaint(cell: OsWorkbookCell | null | undefined) {
	const format = cell?.format;
	const decoration = [
		format?.underline ? "underline" : "",
		format?.strike ? "line-through" : "",
	]
		.filter(Boolean)
		.join(" ");
	return {
		background: format?.fillColor,
		color: format?.textColor,
		fontSize: format?.fontSize,
		fontWeight: format?.bold ? 700 : undefined,
		fontStyle: format?.italic ? "italic" : undefined,
		textDecoration: decoration || undefined,
		textAlign:
			format?.horizontalAlign ??
			(isErrorValue(cell?.value)
				? "center"
				: typeof cell?.value === "number"
					? "right"
					: undefined),
	} as const;
}

/** `data-kind` drives number, error and wrap styling in `output-views.css`. */
export function sheetCellKind(cell: OsWorkbookCell | null | undefined) {
	if (isErrorValue(cell?.value)) return "error";
	if (typeof cell?.value === "number") return "number";
	if (typeof cell?.value === "boolean") return "boolean";
	return undefined;
}

/** The column header text: its letter, plus its name when it has one. */
export function SheetColumnHeading({
	index,
	label,
}: {
	index: number;
	label: string;
}) {
	const letter = columnLabel(index);
	const named = label.trim() !== "" && label !== letter;
	return (
		<span className="sheet-column-heading">
			<span className="sheet-column-letter" aria-hidden={named || undefined}>
				{letter}
			</span>
			{named ? <span className="sheet-column-name">{label}</span> : null}
		</span>
	);
}
