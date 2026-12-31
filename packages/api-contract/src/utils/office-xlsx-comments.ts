import {
	OS_OUTPUT_COMMENTS_PER_THREAD_MAX,
	type ImportedExcelComment,
	type WordCommentMessage,
} from "../schemas/os-output-comments";
import { parseWorkbookRange } from "./os-workbook-pivot";
import {
	attr,
	descendants,
	firstChild,
	parseXml,
	xmlText,
	type XmlElement,
} from "./office-xml";
import type { ZipReader } from "./office-zip";

/** Excel uses _xHHHH_ for characters that cannot be represented directly in XML. */
const excelText = (text: string) =>
	text.replace(/_x([0-9a-f]{4})_/gi, (_, hex: string) =>
		String.fromCharCode(Number.parseInt(hex, 16)),
	);

export async function readExcelPeople(
	zip: ZipReader,
	part: string | undefined,
) {
	const xml = part && (await zip.text(part));
	return new Map(
		xml
			? [...descendants(parseXml(xml), "person")].flatMap((person) => {
					const id = attr(person, "id")?.toLowerCase();
					const name = excelText(attr(person, "displayName") ?? "").trim();
					return id && name ? [[id, name] as const] : [];
				})
			: [],
	);
}

export async function readExcelComments(
	zip: ZipReader,
	relationships: Iterable<{ type: string; target: string }>,
	people: ReadonlyMap<string, string>,
	limits: { rows: number; columns: number },
	sheetId: string,
	available: number,
) {
	const comments: ImportedExcelComment[] = [];
	const threaded = new Map<string, XmlElement>();
	const notes: Array<{ element: XmlElement; authors: string[] }> = [];
	let omitted = 0;
	let detailsLost = false;
	for (const { type, target } of relationships) {
		const relation = type.split("/").at(-1)?.toLowerCase();
		if (relation !== "threadedcomment" && relation !== "comments") continue;
		const xml = await zip.text(target);
		if (!xml) {
			omitted++;
			continue;
		}
		const part = parseXml(xml);
		if (relation === "threadedcomment") {
			for (const element of descendants(part, "threadedComment")) {
				const id = attr(element, "id")?.toLowerCase();
				if (id) threaded.set(id, element);
				else detailsLost = true;
			}
		} else {
			const authors = [...descendants(part, "author")].map((element) =>
				excelText(xmlText(element)),
			);
			for (const element of descendants(part, "comment"))
				notes.push({ element, authors });
		}
	}
	const replies = Map.groupBy(
		[...threaded.values()].filter((element) => attr(element, "parentId")),
		(element) => attr(element, "parentId")!.toLowerCase(),
	);
	const message = (
		author: string | undefined,
		text: string,
		date?: string,
	): WordCommentMessage | undefined => {
		const body = excelText(text).trim();
		if (!body) return;
		const name = author?.trim() || "Unknown Excel author";
		// Excel writes comment times in UTC without saying so.
		const time =
			date && Date.parse(/(z|[+-]\d\d:\d\d)$/i.test(date) ? date : `${date}Z`);
		detailsLost ||=
			body.length > 10_000 || name.length > 200 || !author?.trim();
		return {
			authorName: name.slice(0, 200),
			body: body.slice(0, 10_000),
			...(typeof time === "number" && Number.isFinite(time)
				? { createdAt: new Date(time).toISOString() }
				: {}),
		};
	};
	const modernMessage = (element: XmlElement) => {
		detailsLost ||= Boolean(firstChild(element, "mentions"));
		const text = firstChild(element, "text");
		return message(
			people.get(attr(element, "personId")?.toLowerCase() ?? ""),
			text ? xmlText(text) : "",
			attr(element, "dT"),
		);
	};
	const add = (
		element: XmlElement,
		root: WordCommentMessage | undefined,
		answers?: WordCommentMessage[],
	) => {
		const ref = parseWorkbookRange(attr(element, "ref") ?? "");
		if (
			!root ||
			!ref ||
			ref.rowStart !== ref.rowEnd ||
			ref.columnStart !== ref.columnEnd ||
			ref.rowStart >= limits.rows ||
			ref.columnStart >= limits.columns ||
			comments.length >= available
		) {
			omitted++;
			return;
		}
		comments.push({
			...root,
			sheetId,
			row: ref.rowStart,
			column: ref.columnStart,
			...(answers?.length ? { replies: answers } : {}),
		});
	};
	for (const [id, element] of threaded) {
		const parent = attr(element, "parentId")?.toLowerCase();
		if (parent) {
			detailsLost ||=
				!threaded.has(parent) ||
				Boolean(attr(threaded.get(parent)!, "parentId"));
			continue;
		}
		if (["1", "true"].includes(attr(element, "done") ?? "")) {
			omitted++;
			continue;
		}
		const answers = [];
		for (const reply of replies.get(id) ?? []) {
			const answer = modernMessage(reply);
			if (answer && answers.length < OS_OUTPUT_COMMENTS_PER_THREAD_MAX - 1)
				answers.push(answer);
			else detailsLost = true;
		}
		add(element, modernMessage(element), answers);
	}
	for (const { element, authors } of notes) {
		const authorId = attr(element, "authorId");
		const author =
			authorId === undefined ? undefined : authors[Number(authorId)];
		// Excel stores a compatibility note under tc=<thread ID> for each modern comment.
		if (
			author?.startsWith("tc=") &&
			threaded.has(author.slice(3).toLowerCase())
		)
			continue;
		const text = firstChild(element, "text");
		detailsLost ||= Boolean(text && firstChild(text, "r"));
		const body = text ? [...descendants(text, "t")].map(xmlText).join("") : "";
		add(element, message(author, body));
	}
	return { comments, omitted, detailsLost };
}
