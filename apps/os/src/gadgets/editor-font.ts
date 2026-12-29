import { loadableSlideFontFamily } from "../lib/slide-fonts";

/**
 * Show the font a file names. The editor's frame has no network, so the page
 * around it fetches the font; until then the next font in the stack shows.
 */
export function loadEditorFont(
	bridge: { call<T>(method: string, args?: unknown): Promise<T> },
	slot: string,
	font: string | undefined,
): void {
	const family = loadableSlideFontFamily(font);
	if (!family) return;
	const key = family.toLowerCase();
	for (const style of document.head.querySelectorAll("style[data-editor-font]"))
		if (style.getAttribute("data-editor-font") === key) return;
	const style = document.createElement("style");
	style.setAttribute("data-editor-font", key);
	document.head.append(style);
	bridge.call<string>("outputs.font", { slot, font: family }).then(
		(faces) => {
			style.textContent = faces;
		},
		() => undefined,
	);
}
