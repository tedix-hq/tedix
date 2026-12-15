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
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	blocksFromRichText,
	richTextFromBlocks,
} from "@tedix/api-contract/utils/os-document";

export type DocumentContent = Extract<OsOutputContent, { kind: "document" }>;
export type SheetContent = Extract<OsOutputContent, { kind: "sheet" }>;
export type PresentationContent = Extract<
	OsOutputContent,
	{ kind: "presentation" }
>;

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
					width: 120,
				}))
			: [{ id: "column-1", label: "A", width: 120 }];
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

export function activeWorkbookSheet(workbook: OsWorkbook): OsWorkbookSheet {
	return (
		workbook.sheets.find((sheet) => sheet.id === workbook.activeSheetId) ??
		workbook.sheets[0]!
	);
}

export function projectWorkbook(workbook: OsWorkbook): SheetContent {
	const active = activeWorkbookSheet(workbook);
	return {
		kind: "sheet",
		columns: active.columns.map((column) => column.label),
		rows: active.rows.map((row) =>
			active.columns.map((_, index) => row[index]?.value ?? null),
		),
		workbook,
	};
}

function canvasSlideFromProjection(
	title: string,
	bullets: readonly string[],
	notes: string | undefined,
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
		layout: "title-content",
		background: "#ffffff",
		elements,
		...(notes ? { notes } : {}),
	};
}

export function deckFromProjection(
	content: Omit<PresentationContent, "deck">,
): OsPresentationDeck {
	const slides = content.slides.map((slide, index) =>
		canvasSlideFromProjection(slide.title, slide.bullets, slide.notes, index),
	);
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
			const title =
				ordered.find((element) => element.type === "title")?.text ?? slide.name;
			const bullets = ordered
				.filter((element) => element.type === "bullet")
				.flatMap((element) => (element.text ?? "").split("\n"))
				.map((item) => item.trim())
				.filter(Boolean)
				.slice(0, 30);
			return {
				title: title.slice(0, 300),
				bullets,
				...(slide.notes ? { notes: slide.notes } : {}),
			};
		}),
		deck,
	};
}

/**
 * The one stored content shape: a document carries its rich text and its
 * block projection, a sheet its workbook, a presentation its deck. Bodies
 * written before a field existed get it built from their projection. Returns
 * the same object when the body is already canonical.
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

/**
 * Loose stored-body variant: only objects carrying one of the office kinds
 * are touched; anything else (plain text, chunk manifests, other JSON) is
 * returned unchanged so callers can distinguish "rewritten" from "skipped".
 */
export function canonicalizeStoredOutputContent(value: unknown): {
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
	// carrying neither is malformed, not legacy — leave it for strict
	// validation to reject.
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
