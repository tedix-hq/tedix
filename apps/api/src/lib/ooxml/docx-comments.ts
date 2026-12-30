import type {
	OsOutputCommentThread,
	WordExportCommentCounts,
} from "@tedix/api-contract/schemas/os-output-comments";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import {
	findPassage,
	isPassageLine,
	passageTextOf,
} from "@tedix/api-contract/utils/text-passage";
import { inlineChange } from "./docx-changes";
import { FIELD_MARK, runXml } from "./docx-inline";
import {
	type DocumentAssets,
	type DocumentContent,
	REL_NS,
	WORD_NS,
} from "./docx-package-types";
import { xmlEscape, xmlPart } from "./zip";

const WORD_2010 = "http://schemas.microsoft.com/office/word/2010/wordml";
const WORD_2012 = "http://schemas.microsoft.com/office/word/2012/wordml";

type Boundary = { offset: number; xml: string };
export type CommentBoundaries = Map<OsRichTextNode, Boundary[]>;

export function commentParts(
	source: DocumentContent["richText"],
	rendered: OsRichTextNode[],
	threads: readonly OsOutputCommentThread[],
	assets: DocumentAssets,
) {
	const boundaries: CommentBoundaries = new Map();
	const open = threads.filter(({ resolvedAt }) => resolvedAt === null);
	const counts: WordExportCommentCounts = { included: 0, skipped: open.length };
	const entries: string[] = [];
	const extended: string[] = [];
	const none = { boundaries, counts, links: [], parts: [], contentTypes: "" };
	if (!open.length) return none;

	// Use the saved comment coordinate space: no generated title, checkbox,
	// contents entries or proposed text. Keep the actual Word run at each offset.
	const pieces: {
		node: OsRichTextNode;
		at: number;
		size: number;
		field: boolean;
	}[] = [];
	let text = "";
	let first = true;
	const visit = (node: OsRichTextNode) => {
		if (assets.changes.get(node)?.all?.insert) return;
		if (!isPassageLine(node)) {
			node.content?.forEach(visit);
			return;
		}
		if (
			!first &&
			!(node.attrs?.suggest as { insert?: unknown } | undefined)?.insert
		)
			text += "\n";
		first = false;
		for (const item of node.content ?? []) {
			if (inlineChange(item).insert) continue;
			const field = item.marks?.find(({ type }) => type === FIELD_MARK)?.attrs
				?.source;
			const value = typeof field === "string" ? field : (item.text ?? "\uFFFC");
			if (!value) continue;
			pieces.push({
				node: item,
				at: text.length,
				size: value.length,
				field: typeof field === "string",
			});
			text += value;
		}
	};
	rendered.forEach(visit);
	if (text !== passageTextOf(source)) return none;

	const add = (piece: (typeof pieces)[number], offset: number, xml: string) => {
		let marks = boundaries.get(piece.node);
		if (!marks) boundaries.set(piece.node, (marks = []));
		marks.push({ offset, xml });
	};
	const write = (
		{ authorName, createdAt, body }: OsOutputCommentThread["comments"][number],
		parent?: string,
	) => {
		const id = entries.length;
		const paraId = (id + 1).toString(16).padStart(8, "0").toUpperCase();
		const date = Date.parse(createdAt);
		const when = Number.isFinite(date)
			? ` w:date="${new Date(date).toISOString()}"`
			: "";
		const paragraph = `<w:p w14:paraId="${paraId}">${runXml(body)}</w:p>`;
		entries.push(
			`<w:comment w:id="${id}" w:author="${xmlEscape(authorName)}"${when}>${paragraph}</w:comment>`,
		);
		extended.push(
			`<w15:commentEx w15:paraId="${paraId}"${parent ? ` w15:paraIdParent="${parent}"` : ""} w15:done="0"/>`,
		);
		return { id, paraId };
	};
	for (const thread of open) {
		const [root, ...replies] = thread.comments;
		if (!root || !thread.present || thread.anchor.kind !== "text") continue;
		const range = findPassage(text, thread.anchor.passage);
		if (!range || !text.slice(range.from, range.to).trim()) continue;
		const start = pieces.find(({ at, size }) => at + size > range.from);
		const end = pieces.findLast(({ at }) => at < range.to);
		if (!start || !end) continue;
		const { id, paraId } = write(root);
		for (const reply of replies) write(reply, paraId);
		add(
			start,
			start.field ? 0 : Math.max(0, range.from - start.at),
			`<w:commentRangeStart w:id="${id}"/>`,
		);
		add(
			end,
			end.field ? end.node.text!.length : Math.min(end.size, range.to - end.at),
			`<w:commentRangeEnd w:id="${id}"/><w:r><w:commentReference w:id="${id}"/></w:r>`,
		);
		counts.included++;
		counts.skipped--;
	}
	if (!entries.length) return none;
	for (const marks of boundaries.values())
		marks.sort((a, b) => a.offset - b.offset);
	return {
		boundaries,
		counts,
		links: [
			{ id: "comments", type: `${REL_NS}/comments`, target: "comments.xml" },
			{
				id: "commentsExtended",
				type: "http://schemas.microsoft.com/office/2011/relationships/commentsExtended",
				target: "commentsExtended.xml",
			},
		],
		parts: [
			xmlPart(
				"word/comments.xml",
				`<w:comments xmlns:w="${WORD_NS}" xmlns:w14="${WORD_2010}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="w14">${entries.join("")}</w:comments>`,
			),
			xmlPart(
				"word/commentsExtended.xml",
				`<w15:commentsEx xmlns:w15="${WORD_2012}">${extended.join("")}</w15:commentsEx>`,
			),
		],
		contentTypes:
			'<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>' +
			'<Override PartName="/word/commentsExtended.xml" ContentType="application/vnd.ms-word.commentsExt+xml"/>',
	};
}
