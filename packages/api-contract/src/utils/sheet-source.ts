const address = /^([A-Z]{1,3})([1-9]\d{0,6})$/;

function workbookCell(value: string) {
	const match = address.exec(value);
	if (!match) return;
	const column = Array.from(match[1]!).reduce(
		(index, letter) => index * 26 + letter.charCodeAt(0) - 64,
		0,
	);
	const row = Number(match[2]);
	if (row <= 1_048_576 && column <= 16_384) return { row, column };
}

export function workbookSourceRange(range: string) {
	const [first, last = first, extra] = range.toUpperCase().split(":");
	const start = workbookCell(first!);
	const end = workbookCell(last!);
	if (extra !== undefined || !start || !end) return;
	if (start.row <= end.row && start.column <= end.column) return { start, end };
}

export const SHEET_SOURCE_MAX_PAGE = 99_999;
export const SHEET_SOURCE_MAX_LINE = 1_000_000;

export const SHEET_SOURCE_PREVIEW_ROWS = 500;
export const SHEET_SOURCE_PREVIEW_COLUMNS = 52;

export function photoAreaFits({
	x,
	y,
	width,
	height,
}: {
	x: number;
	y: number;
	width: number;
	height: number;
}) {
	return (
		[x, y, width, height].every(Number.isInteger) &&
		x >= 0 &&
		y >= 0 &&
		width > 0 &&
		height > 0 &&
		x + width <= 100 &&
		y + height <= 100
	);
}
