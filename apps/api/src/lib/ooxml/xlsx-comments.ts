import type { OsOutputCommentThread } from "@tedix/api-contract/schemas/os-output-comments";
import { MAIN_NS, REL_NS } from "./xlsx-namespaces";
import { columnName, type SheetContent } from "./xlsx-sheet-model";
import { xmlEscape, xmlPart } from "./zip";

const NS =
	"http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments";
const OFFICE_RELS = "http://schemas.microsoft.com/office/2017/10/relationships";
export const XLSX_NOTE_DRAWING_ID = "noteDrawing";

type ExportComment = {
	row: number;
	column: number;
	thread: OsOutputCommentThread;
};

const guid = () => `{${crypto.randomUUID().toUpperCase()}}`;
const escapedCharacters = new RegExp(String.raw`[\x00-\x08\x0B-\x1F]`, "g");
const excelText = (text: string) =>
	xmlEscape(
		text
			.replace(/_(?=x[0-9a-f]{4}_)/gi, "_x005F_")
			.replace(
				escapedCharacters,
				(char) =>
					`_x${char.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}_`,
			),
	);

export function xlsxCommentParts(
	content: SheetContent,
	headerRows: readonly number[],
	threads: readonly OsOutputCommentThread[],
) {
	const perSheet = new Map<number, Map<string, ExportComment>>();
	const sheetIndexes = new Map(
		content.workbook?.sheets.map(({ id }, index) => [id, index]),
	);
	let included = 0;
	let skipped = 0;
	for (const thread of threads) {
		if (thread.resolvedAt) continue;
		const cells = thread.anchor.kind === "cells" && thread.anchor.cells;
		const index = cells ? sheetIndexes.get(cells.sheetId) : undefined;
		const column =
			cells && index !== undefined
				? (content.workbook?.sheets[index]?.columns.findIndex(
						({ id }) => id === cells.firstColumnId,
					) ?? -1)
				: -1;
		if (
			!thread.present ||
			!thread.comments.length ||
			!cells ||
			index === undefined ||
			column < 0
		) {
			skipped++;
			continue;
		}
		const row = cells.firstRow + (headerRows[index] ?? 0);
		const ref = `${columnName(column)}${row + 1}`;
		const comments = perSheet.get(index) ?? new Map<string, ExportComment>();
		if (comments.has(ref)) {
			skipped++;
			continue;
		}
		comments.set(ref, { row, column, thread });
		perSheet.set(index, comments);
		included++;
	}
	const people = new Map<string, string>();
	const person = (name: string) => {
		const existing = people.get(name);
		if (existing) return existing;
		const id = guid();
		people.set(name, id);
		return id;
	};
	const sheets = new Map(
		[...perSheet].map(([index, comments]) => {
			const number = index + 1;
			const threaded = `threadedComments/threadedComment${number}.xml`;
			const legacy = `comments${number}.xml`;
			const drawing = `drawings/vmlDrawing${number}.vml`;
			const authors: string[] = [];
			const modern: string[] = [];
			const notes: string[] = [];
			for (const [ref, { thread }] of comments) {
				const rootId = guid();
				authors.push(`tc=${rootId}`);
				for (const [messageIndex, comment] of thread.comments.entries()) {
					const attributes = messageIndex
						? `id="${guid()}" parentId="${rootId}"`
						: `id="${rootId}"`;
					modern.push(
						`<threadedComment ref="${ref}" ${attributes} personId="${person(comment.authorName)}" dT="${xmlEscape(comment.createdAt)}"><text>${excelText(comment.body)}</text></threadedComment>`,
					);
				}
				const body = thread.comments
					.map(({ authorName, body }) => `${authorName}: ${body}`)
					.join("\n\n");
				notes.push(
					`<comment ref="${ref}" authorId="${authors.length - 1}"><text><t xml:space="preserve">${excelText(body.slice(0, 32_767))}</t></text></comment>`,
				);
			}
			return [
				index,
				{
					overrides:
						`<Override PartName="/xl/${threaded}" ContentType="application/vnd.ms-excel.threadedcomments+xml"/>` +
						`<Override PartName="/xl/${legacy}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml"/>`,
					rels: [
						{
							id: "threadedComments",
							type: `${OFFICE_RELS}/threadedComment`,
							target: `../${threaded}`,
						},
						{ id: "notes", type: `${REL_NS}/comments`, target: `../${legacy}` },
						{
							id: XLSX_NOTE_DRAWING_ID,
							type: `${REL_NS}/vmlDrawing`,
							target: `../${drawing}`,
						},
					],
					parts: [
						xmlPart(
							`xl/${threaded}`,
							`<ThreadedComments xmlns="${NS}">${modern.join("")}</ThreadedComments>`,
						),
						xmlPart(
							`xl/${legacy}`,
							`<comments xmlns="${MAIN_NS}"><authors>${authors.map((author) => `<author>${author}</author>`).join("")}</authors><commentList>${notes.join("")}</commentList></comments>`,
						),
						xmlPart(`xl/${drawing}`, noteDrawing(comments.values())),
					],
				},
			] as const;
		}),
	);
	return {
		counts: { included, skipped },
		sheets,
		people: people.size
			? {
					types:
						'<Default Extension="vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/>' +
						'<Override PartName="/xl/persons/person.xml" ContentType="application/vnd.ms-excel.person+xml"/>',
					rel: {
						id: "people",
						type: `${OFFICE_RELS}/person`,
						target: "persons/person.xml",
					},
					part: xmlPart(
						"xl/persons/person.xml",
						`<personList xmlns="${NS}">${[...people].map(([name, id]) => `<person displayName="${excelText(name)}" id="${id}" userId="${excelText(name)}" providerId="None"/>`).join("")}</personList>`,
					),
				}
			: undefined,
	};
}

function noteDrawing(comments: Iterable<ExportComment>) {
	// Older readers display the compatibility notes through these hidden VML boxes.
	const shapes = [...comments].map(
		({ row, column }, index) =>
			`<v:shape id="_x0000_s${1025 + index}" type="#_x0000_t202" style="position:absolute;width:144pt;height:79pt;visibility:hidden" fillcolor="#ffffe1">\n` +
			'<v:textbox/><x:ClientData ObjectType="Note"><x:MoveWithCells/><x:SizeWithCells/>' +
			`<x:Anchor>${column + 1}, 15, ${Math.max(0, row - 1)}, 2, ${column + 3}, 15, ${row + 4}, 2</x:Anchor><x:AutoFill>False</x:AutoFill><x:Row>${row}</x:Row><x:Column>${column}</x:Column></x:ClientData></v:shape>`,
	);
	return (
		'<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">' +
		'<o:shapelayout v:ext="edit"><o:idmap v:ext="edit" data="1"/></o:shapelayout>' +
		'<v:shapetype id="_x0000_t202" coordsize="21600,21600" o:spt="202" path="m,l,21600r21600,l21600,xe"><v:stroke joinstyle="miter"/><v:path gradientshapeok="t" o:connecttype="rect"/></v:shapetype>' +
		shapes.join("") +
		"</xml>"
	);
}
