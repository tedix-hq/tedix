import { documentHeadings } from "./doc-blocks";
import type { Editor } from "./doc-engine";

export function createDocOutline(
	{
		outline,
		toolbar,
		page,
	}: { outline: HTMLElement; toolbar: HTMLElement; page: HTMLElement },
	getEditor: () => Editor | undefined,
) {
	let outlineTimer: ReturnType<typeof setTimeout> | undefined;
	function updateOutlineCurrent() {
		if (outline.hidden) return;
		const threshold = toolbar.getBoundingClientRect().bottom + 40;
		let current = -1;
		for (const [index, node] of [
			...outline.querySelectorAll<HTMLButtonElement>("button"),
		].entries()) {
			const dom = getEditor()?.view.nodeDOM(Number(node.dataset.pos));
			if (
				dom instanceof HTMLElement &&
				dom.getBoundingClientRect().top <= threshold
			)
				current = index;
		}
		for (const [index, node] of [
			...outline.querySelectorAll<HTMLButtonElement>("button"),
		].entries())
			if (index === Math.max(0, current))
				node.setAttribute("aria-current", "true");
			else node.removeAttribute("aria-current");
	}
	function rebuildOutline() {
		clearTimeout(outlineTimer);
		const editor = getEditor();
		if (!editor || page.hidden) return (outline.hidden = true);
		const headings = documentHeadings(editor);
		const room = innerWidth - page.getBoundingClientRect().right;
		if (headings.length < 2 || room < 120) return (outline.hidden = true);
		outline.replaceChildren(
			...headings.map((heading) => {
				const node = document.createElement("button");
				node.type = "button";
				node.dataset.pos = String(heading.pos);
				node.setAttribute("aria-label", heading.label);
				const label = document.createElement("span");
				label.textContent = heading.label;
				const dash = document.createElement("i");
				dash.style.setProperty(
					"--dash",
					`${heading.level === 1 ? 16 : heading.level === 2 ? 11 : 7}px`,
				);
				node.append(label, dash);
				node.onclick = () => {
					const dom = getEditor()?.view.nodeDOM(heading.pos);
					if (dom instanceof HTMLElement)
						dom.scrollIntoView({
							behavior: matchMedia("(prefers-reduced-motion:reduce)").matches
								? "auto"
								: "smooth",
							block: "start",
						});
				};
				return node;
			}),
		);
		outline.hidden = false;
		updateOutlineCurrent();
	}
	function scheduleOutline() {
		clearTimeout(outlineTimer);
		outlineTimer = setTimeout(rebuildOutline, 400);
	}

	return {
		updateOutlineCurrent,
		scheduleOutline,
		stop: () => clearTimeout(outlineTimer),
	};
}
