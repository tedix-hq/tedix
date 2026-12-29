import type {
	OsSlideSheetSource,
	OsSlideSheetValues,
} from "@tedix/api-contract/schemas/os-output-presentation";

const MIME = "application/x-tedix-sheet";
const ATTRIBUTE = "data-tedix-sheet";
export type SheetClipboard = {
	source: OsSlideSheetSource;
	values: OsSlideSheetValues;
};

function sheetClipboardHtml(payload: SheetClipboard, text: string) {
	const node = document.createElement("span");
	node.setAttribute(ATTRIBUTE, JSON.stringify(payload));
	node.textContent = text || " ";
	return node.outerHTML;
}

export function setSheetClipboard(
	data: DataTransfer,
	text: string,
	payload?: SheetClipboard,
) {
	data.setData("text/plain", text);
	if (!payload) return;
	data.setData(MIME, JSON.stringify(payload));
	data.setData("text/html", sheetClipboardHtml(payload, text));
}

export async function writeSheetClipboard(
	text: string,
	payload?: SheetClipboard,
) {
	if (payload) {
		// Native copy also works in sandboxed frames where async clipboard access
		// is denied. Invoke it during the same click as the menu or chart button.
		let copied = false;
		const copy = (event: ClipboardEvent) => {
			if (!event.clipboardData) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			setSheetClipboard(event.clipboardData, text, payload);
			copied = true;
		};
		document.addEventListener("copy", copy, true);
		try {
			document.execCommand?.("copy");
		} finally {
			document.removeEventListener("copy", copy, true);
		}
		if (copied) return;
		await navigator.clipboard.write([
			new ClipboardItem({
				"text/plain": new Blob([text], { type: "text/plain" }),
				"text/html": new Blob([sheetClipboardHtml(payload, text)], {
					type: "text/html",
				}),
			}),
		]);
	} else await navigator.clipboard.writeText(text);
}

export function readSheetClipboard(data: DataTransfer): unknown {
	let raw = data.getData(MIME);
	if (!raw) {
		const html = data.getData("text/html");
		if (!html.includes(ATTRIBUTE) || html.length > 5_000_000) return undefined;
		const template = document.createElement("template");
		template.innerHTML = html;
		raw =
			template.content
				.querySelector(`[${ATTRIBUTE}]`)
				?.getAttribute(ATTRIBUTE) ?? "";
	}
	if (!raw || raw.length > 3_000_000) return undefined;
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}
