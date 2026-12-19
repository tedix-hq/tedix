import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsDocumentBlock } from "@tedix/api-contract/schemas/os-output-document";
import { diffTokens } from "@/lib/diff/diff-core";

export type VersionChangeLine = {
	kind: "added" | "removed" | "same";
	text: string;
};

export type VersionChanges =
	| {
			kind: "lines";
			lines: VersionChangeLine[];
			added: number;
			removed: number;
	  }
	| { kind: "summary"; sentences: string[] }
	| { kind: "none" };

/** One readable line for a block, so a block is added, removed or edited as a whole. */
function blockLine(block: OsDocumentBlock): string {
	switch (block.type) {
		case "heading":
			return `${"#".repeat(block.level)} ${block.text}`;
		case "paragraph":
		case "quote":
		case "callout":
			return block.text;
		case "code":
			return block.text;
		case "list":
			return block.items
				.map(
					(item, index) => `${block.ordered ? `${index + 1}.` : "•"} ${item}`,
				)
				.join("\n");
		case "checklist":
			return block.items
				.map((item) => `${item.checked ? "[x]" : "[ ]"} ${item.text}`)
				.join("\n");
		case "toggle":
			return `${block.summary}\n${block.text}`;
		case "table":
			return [block.headers, ...block.rows]
				.map((row) => row.join(" | "))
				.join("\n");
		case "divider":
			return "―――";
		default:
			return `[${block.type}]`;
	}
}

const plural = (count: number, one: string, many: string) =>
	`${count} ${count === 1 ? one : many}`;

/**
 * What changed going from `earlier` to `current` — the way restoring would
 * undo. "added" lines are in the earlier version only; "removed" lines are in
 * the current version only. Documents compare block by block; sheets and
 * slides get a plain summary. Nothing is stored: both bodies are already read.
 */
export function describeVersionChanges(
	current: OsOutputContent,
	earlier: OsOutputContent,
): VersionChanges {
	if (current.kind !== earlier.kind) return { kind: "none" };
	if (current.kind === "document" && earlier.kind === "document") {
		const now = current.blocks.map(blockLine);
		const then = earlier.blocks.map(blockLine);
		const ranges = diffTokens(now, then) ?? [
			{ fromA: 0, toA: now.length, fromB: 0, toB: then.length },
		];
		const lines: VersionChangeLine[] = [];
		let at = 0;
		let added = 0;
		let removed = 0;
		for (const range of ranges) {
			for (; at < range.fromA; at++)
				lines.push({ kind: "same", text: now[at]! });
			for (let i = range.fromA; i < range.toA; i++, removed++)
				lines.push({ kind: "removed", text: now[i]! });
			for (let i = range.fromB; i < range.toB; i++, added++)
				lines.push({ kind: "added", text: then[i]! });
			at = range.toA;
		}
		for (; at < now.length; at++) lines.push({ kind: "same", text: now[at]! });
		return added + removed === 0
			? { kind: "none" }
			: { kind: "lines", lines, added, removed };
	}
	if (current.kind === "sheet" && earlier.kind === "sheet") {
		const sentences: string[] = [];
		if (current.rows.length !== earlier.rows.length)
			sentences.push(
				`This version has ${plural(earlier.rows.length, "row", "rows")}; the current version has ${current.rows.length}.`,
			);
		if (current.columns.length !== earlier.columns.length)
			sentences.push(
				`This version has ${plural(earlier.columns.length, "column", "columns")}; the current version has ${current.columns.length}.`,
			);
		const shared = Math.min(current.rows.length, earlier.rows.length);
		let cells = 0;
		for (let r = 0; r < shared; r++) {
			const a = current.rows[r]!;
			const b = earlier.rows[r]!;
			for (let c = 0; c < Math.max(a.length, b.length); c++)
				if (a[c] !== b[c]) cells++;
		}
		if (cells > 0)
			sentences.push(
				`${plural(cells, "cell differs", "cells differ")} in the rows both versions share.`,
			);
		const sharedColumns = Math.min(
			current.columns.length,
			earlier.columns.length,
		);
		let renamed = 0;
		for (let c = 0; c < sharedColumns; c++)
			if (current.columns[c] !== earlier.columns[c]) renamed++;
		if (renamed > 0)
			sentences.push(
				`${plural(renamed, "column name differs", "column names differ")}.`,
			);
		// The grid above mirrors only the active sheet; the workbook also holds
		// other sheets, formulas and formats.
		if (JSON.stringify(current.workbook) !== JSON.stringify(earlier.workbook)) {
			const activeId = current.workbook.activeSheetId;
			const nowSheets = new Map(
				current.workbook.sheets.map((sheet) => [sheet.id, sheet]),
			);
			const thenSheets = new Map(
				earlier.workbook.sheets.map((sheet) => [sheet.id, sheet]),
			);
			const differs = (id: string) =>
				JSON.stringify(nowSheets.get(id)) !==
				JSON.stringify(thenSheets.get(id));
			let otherSheets = 0;
			for (const id of new Set([...nowSheets.keys(), ...thenSheets.keys()]))
				if (id !== activeId && differs(id)) otherSheets++;
			if (sentences.length === 0 && differs(activeId))
				sentences.push("Formulas or formatting differ on this sheet.");
			if (otherSheets > 0)
				sentences.push(
					`${plural(otherSheets, "other sheet differs", "other sheets differ")}.`,
				);
			if (sentences.length === 0)
				sentences.push(
					"Workbook settings differ, such as the open sheet, locale or currency.",
				);
		}
		return sentences.length ? { kind: "summary", sentences } : { kind: "none" };
	}
	if (current.kind === "presentation" && earlier.kind === "presentation") {
		// `slides` is only the text projection of `deck`, so compare the canvas
		// too: a moved element, image or background counts as a slide edit.
		const sentences: string[] = [];
		const nowCount = Math.max(
			current.slides.length,
			current.deck.slides.length,
		);
		const thenCount = Math.max(
			earlier.slides.length,
			earlier.deck.slides.length,
		);
		if (nowCount !== thenCount)
			sentences.push(
				`This version has ${plural(thenCount, "slide", "slides")}; the current version has ${nowCount}.`,
			);
		const same = (a: unknown, b: unknown) =>
			JSON.stringify(a) === JSON.stringify(b);
		let edited = 0;
		for (let i = 0; i < Math.min(nowCount, thenCount); i++)
			if (
				!same(current.slides[i], earlier.slides[i]) ||
				!same(current.deck.slides[i], earlier.deck.slides[i])
			)
				edited++;
		if (edited > 0)
			sentences.push(`${plural(edited, "slide differs", "slides differ")}.`);
		if (!same(current.deck.theme, earlier.deck.theme))
			sentences.push("The deck theme differs.");
		if (!same(current.deck.logo, earlier.deck.logo))
			sentences.push("The deck logo differs.");
		return sentences.length ? { kind: "summary", sentences } : { kind: "none" };
	}
	return { kind: "none" };
}
