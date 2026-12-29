import { markdownDocument } from "@tedix/api-contract/utils/os-document";
import { Fragment, Slice, type Schema } from "@tiptap/pm/model";

/** Pasted HTML as the editor can keep it: Word's lists and page breaks, no dead pictures. */
export function cleanPastedHtml(html: string): string {
	const lists = wordListsToHtml(html);
	if (!/page-break-before:\s*always|src=["']?file:/i.test(lists)) return lists;
	const page = new DOMParser().parseFromString(lists, "text/html");
	// Word names pictures by a path on the computer it ran on.
	for (const picture of page.querySelectorAll('img[src^="file:" i]'))
		picture.remove();
	for (const line of page.querySelectorAll("br")) {
		if (!/page-break-before:\s*always/i.test(line.getAttribute("style") ?? ""))
			continue;
		const mark = page.createElement("div");
		mark.setAttribute("data-doc-page-break", "");
		const block = line.closest("p");
		line.remove();
		if (!block) page.body.append(mark);
		else if (block.textContent?.trim()) block.before(mark);
		else block.replaceWith(mark);
	}
	return page.body.innerHTML;
}

/**
 * Word and Excel put a picture of the whole selection beside its text. The
 * picture counts only when there is no text to paste.
 */
export function pastedPictures(data: DataTransfer | null): File[] {
	const pictures = [...(data?.files ?? [])].filter((file) =>
		file.type.startsWith("image/"),
	);
	const html = pictures.length ? data?.getData("text/html") : "";
	return html &&
		new DOMParser().parseFromString(html, "text/html").body.textContent?.trim()
		? []
		: pictures;
}

const MARKDOWN_BLOCK =
	/^(?:#{1,4} \S|\s*[-*+] \S|\s*\d+[.)] \S|> \S|```|\|.+\|\s*$)/m;
/** Plain text that carries Markdown headings, lists, tables or code, as blocks. */
export function markdownSlice(text: string, schema: Schema): Slice | null {
	if (!MARKDOWN_BLOCK.test(text)) return null;
	const { content } = markdownDocument(text);
	if (content.every((node) => node.type === "paragraph")) return null;
	return new Slice(
		Fragment.fromArray(content.map((node) => schema.nodeFromJSON(node))),
		0,
		0,
	);
}

/**
 * Word puts a list on the clipboard as plain paragraphs: the bullet or number
 * is text, and only `mso-list` in the style says it is a list. This makes them
 * real lists again. Other pasted content is returned as it is.
 */
function wordListsToHtml(html: string): string {
	if (!/mso-list:/i.test(html)) return html;
	const page = new DOMParser().parseFromString(html, "text/html");
	const style = (node: Element) => node.getAttribute("style") ?? "";
	const levelOf = (node: Element) =>
		Number(/mso-list:[^;]*\blevel(\d+)/i.exec(style(node))?.[1] ?? 0);
	let open: { level: number; list: Element }[] = [];
	let last: Element | undefined;
	for (const line of [...page.querySelectorAll("p, h1, h2, h3, h4, h5, h6")]) {
		const level = line.tagName === "P" ? levelOf(line) : 0;
		if (!level) continue;
		const marker = [...line.querySelectorAll("span")].find((node) =>
			/mso-list:\s*ignore/i.test(style(node)),
		);
		const tag = /^\s*\(?[\da-z]+[.)]/i.test(marker?.textContent ?? "")
			? "ol"
			: "ul";
		marker?.remove();
		// Anything between two list lines ends the list.
		if (line.previousElementSibling !== last) open = [];
		while (open.length && open.at(-1)!.level > level) open.pop();
		const same = open.at(-1);
		if (same?.level === level && same.list.localName !== tag) open.pop();
		if (open.at(-1)?.level !== level) {
			const list = page.createElement(tag);
			const parent = open.at(-1)?.list.lastElementChild;
			if (parent) parent.append(list);
			else line.before(list);
			open.push({ level, list });
		}
		const item = page.createElement("li");
		item.append(...line.childNodes);
		open.at(-1)!.list.append(item);
		line.remove();
		last = open[0]!.list;
	}
	return page.body.innerHTML;
}
