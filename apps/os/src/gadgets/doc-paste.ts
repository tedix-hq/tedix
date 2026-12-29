/**
 * Word puts a list on the clipboard as plain paragraphs: the bullet or number
 * is text, and only `mso-list` in the style says it is a list. This makes them
 * real lists again. Other pasted content is returned as it is.
 */
export function wordListsToHtml(html: string): string {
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
