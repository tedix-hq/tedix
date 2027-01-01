import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { isPassageLine } from "@tedix/api-contract/utils/text-passage";

export function compareSavedFigures(doc: OsRichTextNode, rows: string[][]) {
	const passages: { text: string; position: number }[] = [];
	let offset = 0;
	function visit(node: OsRichTextNode) {
		if (!isPassageLine(node)) return node.content?.forEach(visit);
		const text =
			node.type === "codeBlock"
				? ""
				: (node.content ?? []).map((child) => child.text ?? "\n").join("");
		passages.push({ text, position: offset });
		offset += text.length + 1;
	}
	visit(doc);
	const { checked, differences } = compareReportFigures(passages, rows);
	let paragraph = 1;
	return {
		checked,
		differences: differences.map((difference) => {
			while (
				paragraph < passages.length &&
				passages[paragraph]!.position <= difference.position
			)
				paragraph++;
			return { ...difference, paragraph };
		}),
	};
}

const number = String.raw`[+\-−]?\d+(?:\.\d+)?`;
const sheetNumber = new RegExp(`^${number}$`);
const escapePattern = (text: string) =>
	text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const numericValue = (text: string) => Number(text.replace("−", "-"));

export function compareReportFigures(
	passages: { text: string; position: number }[],
	rows: string[][],
) {
	const figures = new Map<string, { row: number; value: string } | null>();
	for (const [row, [label = "", value = ""]] of rows.entries()) {
		const name = label.trim().toLowerCase();
		if (!/\p{L}/u.test(name)) continue;
		const figure =
			sheetNumber.test(value) && Number.isFinite(numericValue(value))
				? { row, value }
				: null;
		// A repeated label is ambiguous even if one of its cells is blank.
		figures.set(name, figures.has(name) ? null : figure);
	}
	const labels = [...figures.keys()]
		.sort((a, b) => b.length - a.length)
		.map(escapePattern)
		.join("|");
	const differences: {
		position: number;
		phrase: string;
		reportValue: string;
		sheetValue: string;
		row: number;
	}[] = [];
	let checked = 0;
	if (!labels) return { checked, differences };

	const claim = new RegExp(
		String.raw`(?<![\p{L}\p{N}_])(${labels})(?:\s*[:=]\s*|\s+(?:is|was|ist|war)\s+)(?:[$€£][ \t\u00a0]*)?(${number})(?=$|[.!?;,](?:\s|$))`,
		"giu",
	);
	for (const { text, position } of passages) {
		if (/^\s*(?:historical|historisch)\s*:/iu.test(text)) continue;
		for (const match of text.trimEnd().matchAll(claim)) {
			const [phrase, label, value] = match;
			const source = figures.get(label!.toLowerCase());
			if (!source || !Number.isFinite(numericValue(value!))) continue;
			checked++;
			if (numericValue(source.value) !== numericValue(value!))
				differences.push({
					position: position + match.index,
					phrase,
					reportValue: value!,
					sheetValue: source.value,
					row: source.row,
				});
		}
	}
	return { checked, differences };
}
