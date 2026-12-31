import type { OsWorkbookPicture } from "../schemas/os-output-workbook";

export function workbookPicturesByCell(pictures: OsWorkbookPicture[] = []) {
	const byCell = new Map<string, OsWorkbookPicture[]>();
	for (const picture of pictures) {
		const key = `${picture.row}:${picture.column}`;
		const cell = byCell.get(key);
		if (cell) cell.push(picture);
		else byCell.set(key, [picture]);
	}
	return byCell;
}
