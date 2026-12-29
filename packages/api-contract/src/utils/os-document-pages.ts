/** The paper a document with a table of contents is printed on: A4. */
export const CONTENTS_PAGE = { width: "17cm", height: "25.7cm" } as const;
export const CONTENTS_PAGE_CSS = "@page{size:A4;margin:2cm}";

/** The parts of the page's elements used here; servers have no such types. */
interface PrintElement {
	ownerDocument: PrintDocument;
	style: { cssText: string };
	textContent: string | null;
	getAttribute(name: string): string | null;
	getBoundingClientRect(): { left: number; width: number };
	getClientRects(): ArrayLike<{ left: number }>;
	querySelector(selector: string): PrintElement | null;
	querySelectorAll(selector: string): Iterable<PrintElement>;
	before(...nodes: unknown[]): void;
	append(...nodes: unknown[]): void;
	replaceWith(...nodes: unknown[]): void;
}
interface PrintDocument {
	styleSheets: Iterable<{ cssRules: Iterable<object> }>;
	createElement(name: "div" | "style"): PrintElement;
}

/**
 * Write the page of each heading into the table of contents.
 *
 * Browsers cannot fill these in while printing, but they break columns by the
 * same rules as pages. So the document is laid out for a moment in columns
 * the size of a page, and the column a heading is in is its page.
 *
 * The PDF export runs this function as text in its own browser: it may use
 * nothing from outside, and gives no function a name.
 */
export function numberContentsPages(
	parts: PrintElement[],
	width: string,
	height: string,
): void {
	const first = parts[0];
	if (!first || !parts.some((part) => part.querySelector("[data-page-of]")))
		return;
	const doc = first.ownerDocument;
	const print = [...doc.styleSheets]
		.flatMap((sheet) => {
			try {
				return [...sheet.cssRules];
			} catch {
				// Another site's fonts, which cannot be read.
				return [];
			}
		})
		.flatMap((rule) =>
			"media" in rule &&
			(rule.media as { mediaText: string }).mediaText === "print"
				? [rule.media as { mediaText: string }]
				: [],
		);
	const pages = doc.createElement("div");
	pages.style.cssText = `display:block!important;position:absolute;left:0;top:0;width:${width};height:${height};columns:${width};column-gap:0;column-fill:auto;visibility:hidden`;
	const breaks = doc.createElement("style");
	// What hides its overflow stays whole in a column, but not on a page.
	breaks.textContent =
		'*{overflow:clip!important}[aria-label="Page break"]{break-after:column!important}';
	for (const media of print) media.mediaText = "all";
	first.before(pages);
	pages.append(breaks, ...parts);
	const start = pages.getBoundingClientRect();
	const numbers = [...pages.querySelectorAll("[data-page-of]")];
	const found = numbers.map((number) => {
		const heading = pages.querySelector(
			`[id="${number.getAttribute("data-page-of")}"]`,
		);
		const box = heading?.getClientRects()[0];
		return box ? 1 + Math.round((box.left - start.left) / start.width) : "";
	});
	pages.replaceWith(...parts);
	for (const media of print) media.mediaText = "print";
	for (const [index, number] of numbers.entries())
		number.textContent = String(found[index]);
}
