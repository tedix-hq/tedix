import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsWorkbookCell } from "@tedix/api-contract/schemas/os-output-workbook";

export type StagedOutputMarks = {
	blocks?: ReadonlySet<number>;
	cells?: ReadonlyMap<string, ReadonlySet<string>>;
	slides?: ReadonlySet<string>;
	removed: number;
};

const same = (a: unknown, b: unknown) =>
	a === b || JSON.stringify(a) === JSON.stringify(b);

function visibleCell(cell: OsWorkbookCell | null | undefined) {
	return cell?.input || cell?.format || cell?.value != null ? cell : null;
}

/** Mark the units visible in the staged file; count deletions with no remaining position. */
export function stagedOutputDiff(
	base: OsOutputContent | null,
	next: OsOutputContent,
): StagedOutputMarks {
	switch (next.kind) {
		case "document": {
			const before = base?.kind === "document" ? base.richText.content : [];
			const after = next.richText.content;
			let start = 0;
			let oldEnd = before.length;
			let newEnd = after.length;
			while (
				start < oldEnd &&
				start < newEnd &&
				same(before[start], after[start])
			)
				start++;
			while (
				oldEnd > start &&
				newEnd > start &&
				same(before[oldEnd - 1], after[newEnd - 1])
			) {
				oldEnd--;
				newEnd--;
			}
			const blocks = new Set<number>();
			for (let index = start; index < newEnd; index++)
				if (index >= oldEnd || !same(before[index], after[index]))
					blocks.add(index);
			return { blocks, removed: Math.max(0, oldEnd - newEnd) };
		}
		case "sheet": {
			const before = base?.kind === "sheet" ? base.workbook.sheets : [];
			const cells = new Map<string, ReadonlySet<string>>();
			let removed = 0;
			for (const sheet of next.workbook.sheets) {
				const rows = before.find(({ id }) => id === sheet.id)?.rows ?? [];
				const changed = new Set<string>();
				for (let r = 0; r < Math.max(rows.length, sheet.rows.length); r++) {
					const oldRow = rows[r] ?? [];
					const newRow = sheet.rows[r] ?? [];
					for (let c = 0; c < Math.max(oldRow.length, newRow.length); c++) {
						if (same(visibleCell(oldRow[c]), visibleCell(newRow[c]))) continue;
						if (r < sheet.rows.length && c < sheet.columns.length)
							changed.add(`${r}:${c}`);
						else removed++;
					}
				}
				cells.set(sheet.id, changed);
			}
			for (const sheet of before)
				if (!cells.has(sheet.id))
					for (const row of sheet.rows)
						removed += row.filter(visibleCell).length;
			return { cells, removed };
		}
		case "presentation": {
			const previous = base?.kind === "presentation" ? base.deck : null;
			const before = new Map(
				previous?.slides.map((slide) => [slide.id, slide]),
			);
			const slides = new Set<string>();
			const styleChanged = !same(previous?.theme, next.deck.theme);
			const retained = next.deck.slides.filter(({ id }) => before.has(id));
			const retainedIds = new Set(retained.map(({ id }) => id));
			const oldOrder = previous?.slides.filter(({ id }) => retainedIds.has(id));
			retained.forEach(({ id }, index) => {
				if (oldOrder?.[index]?.id !== id) slides.add(id);
			});
			for (const slide of next.deck.slides)
				if (styleChanged || !same(before.get(slide.id), slide))
					slides.add(slide.id);
			return { slides, removed: before.size - retained.length };
		}
		case "video":
			return { removed: 0 };
	}
}
