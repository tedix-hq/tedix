import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type {
	OsPresentationCanvasSlide,
	OsPresentationDeck,
	OsPresentationElement,
} from "@tedix/api-contract/schemas/os-output-presentation";
import type {
	OsSheetCell,
	OsWorkbook,
	OsWorkbookCell,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	blocksFromRichText,
	richTextFromBlocks,
} from "@tedix/api-contract/utils/os-document";
import {
	activeWorkbookSheet,
	isFormulaCell,
	projectWorkbook,
} from "@tedix/api-contract/utils/workbook-literals";
import { slideTextWithoutLinks } from "@tedix/api-contract/utils/presentation-links";
import type {
	DocumentContent,
	SheetContent,
	PresentationContent,
} from "@tedix/api-contract/schemas/os-output-content";

/**
 * A content body a writer may send before the store canonicalizes it: the
 * editor-owned fields may still be absent. Stored bodies always carry them.
 */
export type OsOutputContentDraft =
	| (Omit<DocumentContent, "richText"> & {
			richText?: DocumentContent["richText"];
	  })
	| (Omit<SheetContent, "workbook"> & { workbook?: OsWorkbook })
	| (Omit<PresentationContent, "deck"> & { deck?: OsPresentationDeck })
	| Extract<OsOutputContent, { kind: "video" }>;

export const PRESENTATION_WIDTH = 1200;
export const PRESENTATION_HEIGHT = 675;

function workbookCellFromProjection(
	cell: OsSheetCell | undefined,
): OsWorkbookCell {
	return {
		input: cell === null || cell === undefined ? "" : String(cell),
		value: cell ?? null,
	};
}

export function workbookFromProjection(
	content: Omit<SheetContent, "workbook">,
): OsWorkbook {
	const sheetId = "sheet-1";
	const columns =
		content.columns.length > 0
			? content.columns.map((label, index) => ({
					id: `column-${index + 1}`,
					label,
					gridLabel: false,
					width: 120,
				}))
			: [{ id: "column-1", label: "A", gridLabel: true, width: 120 }];
	return {
		activeSheetId: sheetId,
		sheets: [
			{
				id: sheetId,
				name: "Sheet1",
				columns,
				rows: content.rows.map((row) =>
					columns.map((_, index) => workbookCellFromProjection(row[index])),
				),
				frozenRows: 0,
				frozenColumns: 0,
			},
		],
	};
}

function canvasSlideFromProjection(
	{ title, bullets, notes, skipped }: PresentationContent["slides"][number],
	index: number,
): OsPresentationCanvasSlide {
	const id = `legacy-slide-${index + 1}`;
	const elements: OsPresentationElement[] = [
		{
			id: `${id}-title`,
			type: "title",
			x: 72,
			y: 64,
			width: 1056,
			height: 96,
			text: title,
			style: { fontSize: 46, fontWeight: "bold", color: "#161616" },
		},
	];
	if (bullets.length > 0) {
		elements.push({
			id: `${id}-bullets`,
			type: "bullet",
			x: 96,
			y: 190,
			width: 1008,
			height: 360,
			text: bullets.join("\n"),
			style: { fontSize: 28, color: "#282828" },
		});
	}
	return {
		id,
		name: title || `Slide ${index + 1}`,
		nameMode: "title",
		layout: "title-content",
		background: "#ffffff",
		elements,
		...(notes ? { notes } : {}),
		...(skipped ? { skipped } : {}),
	};
}

export function deckFromProjection(
	content: Omit<PresentationContent, "deck">,
): OsPresentationDeck {
	const slides = content.slides.map(canvasSlideFromProjection);
	return {
		width: PRESENTATION_WIDTH,
		height: PRESENTATION_HEIGHT,
		activeSlideId: slides[0]?.id ?? "slide-1",
		slides,
	};
}

export function projectDeck(deck: OsPresentationDeck): PresentationContent {
	return {
		kind: "presentation",
		slides: deck.slides.map((slide) => {
			const ordered = [...slide.elements].sort(
				(a, b) => a.y - b.y || a.x - b.x,
			);
			const title = ordered.find((element) => element.type === "title")?.text;
			const bullets = ordered
				.filter((element) => element.type === "bullet")
				.flatMap((element) => (element.text ?? "").split("\n"))
				.map((item) => slideTextWithoutLinks(item).trim())
				.filter(Boolean)
				.slice(0, 30);
			return {
				title: (title === undefined
					? slide.name
					: slideTextWithoutLinks(title)
				).slice(0, 300),
				bullets,
				...(slide.notes ? { notes: slide.notes } : {}),
				...(slide.skipped ? { skipped: true } : {}),
			};
		}),
		deck,
	};
}

/**
 * The one stored content shape: a document carries its rich text and its
 * block projection, a sheet its workbook, a presentation its deck. A field the
 * writer left out is built from the projection. Returns the same object when
 * the content is already canonical.
 */
export function canonicalizeOutputContent(
	content: OsOutputContentDraft,
): OsOutputContent {
	switch (content.kind) {
		case "document": {
			const richText = content.richText ?? richTextFromBlocks(content.blocks);
			const blocks = content.blocks?.length
				? content.blocks
				: blocksFromRichText(richText);
			return content.richText === richText && content.blocks === blocks
				? (content as DocumentContent)
				: { ...content, richText, blocks };
		}
		case "sheet":
			return content.workbook
				? (content as SheetContent)
				: projectWorkbook(workbookFromProjection(content));
		case "presentation":
			return content.deck
				? (content as PresentationContent)
				: { ...content, deck: deckFromProjection(content) };
		case "video":
			return content;
	}
}

const shownCell = (value: unknown) =>
	value === null || value === undefined ? "empty" : JSON.stringify(value);

/**
 * Where a sheet's rows and its workbook say different things, or null when
 * they agree. Only the workbook is stored; the rows are its projection, so a
 * body whose rows were changed without the workbook would save nothing.
 * Formula cells are skipped: their values come from a calculation.
 */
export function sheetRowsDisagreement(content: SheetContent): string | null {
	const sheet = activeWorkbookSheet(content.workbook);
	const width = Math.max(content.columns.length, sheet.columns.length);
	for (let column = 0; column < width; column++) {
		const label = content.columns[column] ?? null;
		const stored = sheet.columns[column]?.label ?? null;
		if (label !== stored)
			return `column ${column + 1} is named ${shownCell(label)} in columns but ${shownCell(stored)} in the workbook`;
	}
	const height = Math.max(content.rows.length, sheet.rows.length);
	for (let row = 0; row < height; row++)
		for (let column = 0; column < width; column++) {
			const cell = sheet.rows[row]?.[column];
			if (cell && isFormulaCell(cell)) continue;
			const wanted = content.rows[row]?.[column] ?? null;
			const stored = cell?.value ?? null;
			if (wanted !== stored)
				return `row ${row + 1}, column ${column + 1} is ${shownCell(wanted)} in rows but ${shownCell(stored)} in the workbook`;
		}
	return null;
}

/**
 * Loose variant for the two body writers: only objects carrying one of the
 * office kinds are touched; anything else (plain text, other JSON) is
 * returned unchanged so callers can distinguish "completed" from "skipped".
 */
export function canonicalizeDraftContent(value: unknown): {
	canonical: boolean;
	content: unknown;
} {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return { canonical: false, content: value };
	const body = value as Record<string, unknown>;
	const kind = body.kind;
	if (kind !== "document" && kind !== "sheet" && kind !== "presentation")
		return { canonical: false, content: value };
	// Canonicalization needs one projection to build the rest from. A body
	// carrying neither is malformed; leave it for strict validation to reject.
	const loadable =
		(kind === "document" &&
			(body.richText !== undefined || Array.isArray(body.blocks))) ||
		(kind === "sheet" &&
			(body.workbook !== undefined ||
				(Array.isArray(body.columns) && Array.isArray(body.rows)))) ||
		(kind === "presentation" &&
			(body.deck !== undefined || Array.isArray(body.slides)));
	if (!loadable) return { canonical: false, content: value };
	const canonical = canonicalizeOutputContent(value as OsOutputContentDraft);
	return { canonical: canonical !== value, content: canonical };
}
