import { externalWorkbookLink } from "@tedix/api-contract/utils/workbook-links";

/** A complete, single-line link; delimiters can be escaped in imported text. */
export function* slideTextLinks(text: string) {
	for (const match of text.matchAll(
		/\[((?:\\[\\[\]]|\\(?![\\[\]])|[^\\[\]\r\n])+)\]\(((?:\\[\\()]|\([^()\s]*\)|[^()\\\s])+)\)/g,
	)) {
		const [source, label, target] = match;
		yield {
			source,
			index: match.index,
			label: label!.replace(/\\([\\[\]])/g, "$1"),
			href: externalWorkbookLink(target!.replace(/\\([\\()])/g, "$1")),
		};
	}
}

export function writeSlideLink(label: string, href: string) {
	return label
		.split(/(\r\n|\r|\n)/)
		.map((line) =>
			line && !/[\r\n]/.test(line)
				? `[${line.replace(/[\\[\]]/g, "\\$&")}](${href.replace(/[\\()]/g, "\\$&")})`
				: line,
		)
		.join("");
}

/** Find and replace slide words without searching or rewriting destinations. */
export function mapSlideLinkText(text: string, map: (text: string) => string) {
	let result = "";
	let offset = 0;
	for (const { index, source, label, href } of slideTextLinks(text)) {
		if (!href) continue;
		result += map(text.slice(offset, index));
		const next = map(label);
		result += next === label ? source : next ? writeSlideLink(next, href) : "";
		offset = index + source.length;
	}
	return result + map(text.slice(offset));
}

export function slideTextWithoutLinks(text: string) {
	let result = "";
	let offset = 0;
	for (const { index, source, label, href } of slideTextLinks(text)) {
		if (!href) continue;
		result += text.slice(offset, index) + label;
		offset = index + source.length;
	}
	return result + text.slice(offset);
}
