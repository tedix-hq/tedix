import type {
	DocumentContent,
	OsOutputContent,
} from "@tedix/api-contract/schemas/os-output-content";
import type { OsOutputContentPatch } from "@tedix/api-contract/schemas/os-output-patch";
import type {
	OsDocumentBlock,
	OsRichTextNode,
} from "@tedix/api-contract/schemas/os-output-document";
import { blocksFromRichText } from "@tedix/api-contract/utils/os-document";
import {
	type SheetChange,
	sheetChanges,
} from "@tedix/api-contract/utils/sheet-changes";
import { documentSchema } from "@tedix/document-model/schema";
import { canonicalJsonText } from "@/lib/diff/canonical-json";
import {
	type CharSpan,
	type DiffRange,
	diffTokens,
	diffWords,
	preservedFraction,
} from "@/lib/diff/diff-core";

export type DocumentVersionChange = {
	current: string[];
	earlier: string[];
	inline: ReturnType<typeof diffWords>;
	cells?: TableCellChange[];
	patch: OsOutputContentPatch;
};

type TableCellChange = {
	table: number;
	row: number;
	column: number;
	before: string;
	after: string;
};

export type VersionChanges =
	| { kind: "document"; parts: DocumentVersionChange[]; context: string[][] }
	| { kind: "sheet"; changes: SheetChange[] }
	| { kind: "summary"; sentences: string[] }
	| { kind: "none" };

const tableCellSeparator = " | ";

/** A readable description for a top-level document block. */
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
				.map((row) => row.join(tableCellSeparator))
				.join("\n");
		case "divider":
			return "―――";
		case "tableOfContents":
			return "[Table of contents]";
		default:
			return `[${block.type}]`;
	}
}

function nodeLabel(node: OsRichTextNode): string {
	if (node.type === "paragraph")
		return (
			node.content
				?.map((child) =>
					child.type === "hardBreak" ? "\n" : (child.text ?? `[${child.type}]`),
				)
				.join("") || "[Empty paragraph]"
		);
	const block = blocksFromRichText({ type: "doc", content: [node] })[0];
	return (block && blockLine(block)) || `[${node.type}]`;
}

function tableCellChanges(
	current: OsRichTextNode,
	earlier: OsRichTextNode,
	table: number,
) {
	const [before, after] = [current, earlier].map(
		(node) => blocksFromRichText({ type: "doc", content: [node] })[0],
	);
	if (before?.type !== "table" || after?.type !== "table") return null;
	const currentRows = [before.headers, ...before.rows];
	const earlierRows = [after.headers, ...after.rows];
	if (
		currentRows.length !== earlierRows.length ||
		currentRows.some((row, index) => row.length !== earlierRows[index]!.length)
	) {
		return null;
	}
	const original: CharSpan[] = [];
	const modified: CharSpan[] = [];
	const cells: TableCellChange[] = [];
	let hasOtherTableChanges =
		visibleKey({ ...current, content: [] }) !==
		visibleKey({ ...earlier, content: [] });
	let currentOffset = 0;
	let earlierOffset = 0;
	for (const [rowIndex, row] of currentRows.entries()) {
		const beforeRow = current.content?.[rowIndex];
		const afterRow = earlier.content?.[rowIndex];
		if (
			beforeRow &&
			afterRow &&
			visibleKey({ ...beforeRow, content: [] }) !==
				visibleKey({ ...afterRow, content: [] })
		)
			hasOtherTableChanges = true;
		let column = 1;
		for (const [index, cell] of row.entries()) {
			const earlierCell = earlierRows[rowIndex]![index]!;
			const beforeNode = beforeRow?.content?.[index];
			const afterNode = afterRow?.content?.[index];
			const span = Number(beforeNode?.attrs?.colspan ?? 1);
			if (
				span !== Number(afterNode?.attrs?.colspan ?? 1) ||
				Number(beforeNode?.attrs?.rowspan ?? 1) !==
					Number(afterNode?.attrs?.rowspan ?? 1)
			)
				hasOtherTableChanges = true;
			if (
				cell !== earlierCell ||
				(beforeNode &&
					afterNode &&
					visibleKey(beforeNode) !== visibleKey(afterNode))
			) {
				cells.push({
					table,
					row: rowIndex + 1,
					column,
					before: cell,
					after: earlierCell,
				});
			}
			if (cell !== earlierCell) {
				original.push({ from: currentOffset, to: currentOffset + cell.length });
				modified.push({
					from: earlierOffset,
					to: earlierOffset + earlierCell.length,
				});
			}
			const separatorLength =
				index === row.length - 1 ? 1 : tableCellSeparator.length;
			currentOffset += cell.length + separatorLength;
			earlierOffset += earlierCell.length + separatorLength;
			column += span;
		}
	}
	return {
		inline: original.length ? { original, modified } : null,
		cells: !hasOtherTableChanges && cells.length ? cells : undefined,
	};
}

/**
 * The block as the editor would hold it, without what nobody sees. An imported
 * body leaves defaults out and a saved one spells them out, so both are filled
 * in first. A detail that is not set and the id a copied link gives a heading
 * do not count.
 */
function visibleKey(node: OsRichTextNode): string {
	let filled: unknown = node;
	try {
		filled = documentSchema().nodeFromJSON(node).toJSON();
	} catch {
		// Something the editor does not know is compared as it was saved.
	}
	return canonicalJsonText(
		JSON.parse(
			JSON.stringify(filled, (name, value) =>
				value === null || name === "headingId" ? undefined : value,
			),
		),
	);
}

/** Split out a clear paragraph edit next to inserted or removed blocks. */
function paragraphMatch(
	paragraph: OsRichTextNode,
	candidates: OsRichTextNode[],
): number {
	if (paragraph.type !== "paragraph" || candidates.length > 16) return -1;
	const text = nodeLabel(paragraph);
	if (text.length > 2_000) return -1;
	let match = -1;
	for (const [index, candidate] of candidates.entries()) {
		if (candidate.type !== "paragraph") continue;
		const other = nodeLabel(candidate);
		if (other.length > 2_000) continue;
		const spans = diffWords(text, other);
		if (
			!spans ||
			preservedFraction(text, spans.original) < 0.5 ||
			preservedFraction(other, spans.modified) < 0.5
		)
			continue;
		if (match !== -1) return -1;
		match = index;
	}
	return match;
}

function comparableDocumentBlocks(content: DocumentContent): OsRichTextNode[] {
	const blocks = content.richText.content;
	const last = blocks.at(-1);
	// The editor adds a blank paragraph after a final table so typing can
	// continue below it. Leave that paragraph in place when restoring the table.
	if (
		blocks.at(-2)?.type === "table" &&
		last?.type === "paragraph" &&
		visibleKey(last) === visibleKey({ type: "paragraph" })
	) {
		return blocks.slice(0, -1);
	}
	return blocks;
}

function documentChanges(
	current: DocumentContent,
	earlier: DocumentContent,
	comparison = false,
): VersionChanges {
	const now = comparableDocumentBlocks(current);
	const then = comparableDocumentBlocks(earlier);
	const ranges = diffTokens(now.map(visibleKey), then.map(visibleKey));
	if (!ranges)
		return {
			kind: "summary",
			sentences: ["Too many blocks differ to show individual changes."],
		};

	const parts: DocumentVersionChange[] = [];
	const context: string[][] = [];
	let tableCount = 0;
	const tableNumbers = now.map((node) =>
		node.type === "table" ? ++tableCount : 0,
	);
	let cursor = 0;
	const addPart = ({ fromA, toA, fromB, toB }: DiffRange) => {
		if (fromA === toA && fromB === toB) return;
		context.push(now.slice(cursor, fromA).map(nodeLabel));
		cursor = toA;
		const before = now.slice(fromA, toA);
		const after = then.slice(fromB, toB);
		const currentLabels = before.map(nodeLabel);
		const earlierLabels = after.map(nodeLabel);
		let inline: DocumentVersionChange["inline"] = null;
		let cells: TableCellChange[] | undefined;
		if (before.length === 1 && after.length === 1) {
			const [currentBlock] = before;
			const [earlierBlock] = after;
			if (
				currentBlock?.type === "paragraph" &&
				earlierBlock?.type === "paragraph" &&
				currentLabels[0] !== earlierLabels[0]
			)
				inline = diffWords(currentLabels[0]!, earlierLabels[0]!);
			if (currentBlock?.type === "table" && earlierBlock?.type === "table") {
				const table = tableCellChanges(
					currentBlock,
					earlierBlock,
					tableNumbers[fromA]!,
				);
				inline = table?.inline ?? null;
				cells = table?.cells;
			}
		}
		parts.push({
			current: currentLabels,
			earlier: earlierLabels,
			inline,
			...(cells && { cells }),
			patch: {
				kind: "document",
				ops: [
					{
						op: "splice",
						path: ["richText", "content"],
						hunks: [
							{
								at: fromA,
								remove: before.length,
								insert: JSON.parse(JSON.stringify(after)),
							},
						],
					},
				],
			},
		});
	};
	for (const { fromA, toA, fromB, toB } of ranges) {
		const before = now.slice(fromA, toA);
		const after = then.slice(fromB, toB);
		if (comparison && (!before.length || !after.length)) {
			for (let a = fromA; a < toA; a++)
				addPart({ fromA: a, toA: a + 1, fromB, toB: fromB });
			for (let b = fromB; b < toB; b++)
				addPart({ fromA, toA: fromA, fromB: b, toB: b + 1 });
			continue;
		}
		// Adjacent replacements have no unchanged block between them to anchor
		// a split. Pair by position only when the block types also line up.
		if (
			before.length === after.length &&
			before.every((node, offset) => node.type === after[offset]?.type)
		) {
			for (let offset = 0; offset < before.length; offset++) {
				const a = fromA + offset;
				const b = fromB + offset;
				addPart({ fromA: a, toA: a + 1, fromB: b, toB: b + 1 });
			}
			continue;
		}
		const a = after.length === 1 ? paragraphMatch(after[0]!, before) : 0;
		const b = before.length === 1 ? paragraphMatch(before[0]!, after) : 0;
		if (a >= 0 && b >= 0 && (after.length === 1 || before.length === 1)) {
			addPart({ fromA, toA: fromA + a, fromB, toB: fromB + b });
			addPart({
				fromA: fromA + a,
				toA: fromA + a + 1,
				fromB: fromB + b,
				toB: fromB + b + 1,
			});
			addPart({ fromA: fromA + a + 1, toA, fromB: fromB + b + 1, toB });
			continue;
		}
		addPart({ fromA, toA, fromB, toB });
	}
	if (parts.length) {
		context.push(now.slice(cursor).map(nodeLabel));
		return { kind: "document", parts, context };
	}
	if (
		canonicalJsonText(current.appearance) !==
		canonicalJsonText(earlier.appearance)
	)
		return { kind: "summary", sentences: ["The document appearance differs."] };
	return { kind: "none" };
}

/** Read-only comparison in original-to-returned order. */
export function compareDocuments(
	original: DocumentContent,
	returned: DocumentContent,
) {
	return documentChanges(original, returned, true);
}

const plural = (count: number, one: string, many: string) =>
	`${count} ${count === 1 ? one : many}`;

/**
 * What restoring would change, from the current version back to the earlier
 * one. Documents compare rich blocks, sheets their cells; slides get a summary.
 */
export function describeVersionChanges(
	current: OsOutputContent,
	earlier: OsOutputContent,
): VersionChanges {
	if (current.kind !== earlier.kind) return { kind: "none" };
	if (current.kind === "document" && earlier.kind === "document")
		return documentChanges(current, earlier);
	if (current.kind === "sheet" && earlier.kind === "sheet") {
		const changes = sheetChanges(current, earlier);
		return changes.length ? { kind: "sheet", changes } : { kind: "none" };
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
