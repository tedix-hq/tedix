import { documentHeadings } from "./doc-blocks";
import type { Editor } from "./doc-engine";
import type { DocPopovers } from "./doc-popovers";

export function createDocOutline(
	{
		outline,
		headingsMenu,
		toolbar,
		page,
		popovers: { showPop, closePop, isPopOpen },
	}: {
		outline: HTMLElement;
		headingsMenu: HTMLElement;
		toolbar: HTMLElement;
		page: HTMLElement;
		popovers: DocPopovers;
	},
	getEditor: () => Editor | undefined,
) {
	const headingAt = (pos: number) => {
		const dom = getEditor()?.view.nodeDOM(pos);
		return dom instanceof HTMLElement ? dom : undefined;
	};
	let destination: HTMLElement | undefined;
	function currentHeading(positions: number[]) {
		const threshold = toolbar.getBoundingClientRect().bottom + 40;
		const scroller = document.scrollingElement;
		const atEnd =
			scroller &&
			scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1;
		let current = 0;
		for (const [index, pos] of positions.entries()) {
			const heading = headingAt(pos);
			if (!heading) continue;
			const top = heading.getBoundingClientRect().top;
			// Near the end, the chosen heading can run out of room to reach the toolbar.
			if (
				atEnd &&
				heading === destination &&
				top > threshold &&
				top < innerHeight
			)
				return index;
			if (top <= threshold) current = index;
		}
		return current;
	}
	const goTo = (pos: number) => {
		destination = headingAt(pos);
		destination?.scrollIntoView({
			behavior: matchMedia("(prefers-reduced-motion:reduce)").matches
				? "auto"
				: "smooth",
			block: "start",
		});
		updateOutlineCurrent();
	};
	let outlineTimer: ReturnType<typeof setTimeout> | undefined;
	function updateOutlineCurrent() {
		if (outline.hidden) return;
		const nodes = [...outline.querySelectorAll<HTMLButtonElement>("button")];
		const current = currentHeading(
			nodes.map((node) => Number(node.dataset.pos)),
		);
		for (const [index, node] of nodes.entries())
			if (index === current) node.setAttribute("aria-current", "true");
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
				node.onclick = () => goTo(heading.pos);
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

	/** The list of headings, for windows without room for the margin outline. */
	function toggleHeadings(owner: HTMLElement) {
		if (isPopOpen(headingsMenu)) return closePop(headingsMenu);
		const editor = getEditor();
		if (!editor) return;
		const headings = documentHeadings(editor);
		const current = currentHeading(headings.map(({ pos }) => pos));
		headingsMenu.replaceChildren(
			...headings.map((heading, index) => {
				const node = document.createElement("button");
				node.type = "button";
				node.dataset.level = String(heading.level);
				node.textContent = heading.label;
				if (index === current) node.setAttribute("aria-current", "true");
				node.onclick = () => {
					closePop(headingsMenu);
					goTo(heading.pos);
				};
				return node;
			}),
		);
		if (!headings.length) {
			const empty = document.createElement("p");
			empty.className = "doc-mempty";
			empty.textContent = "Headings you add show up here.";
			headingsMenu.append(empty);
		}
		const box = owner.getBoundingClientRect();
		showPop(
			{
				pop: headingsMenu,
				owner,
				kind: "menu",
				onClose: (restoreFocus) => restoreFocus && owner.focus(),
			},
			{ left: box.right, top: box.bottom + 4, alignRight: true },
		);
		const chosen = headingsMenu.querySelector<HTMLButtonElement>(
			"[aria-current=true]",
		);
		chosen?.scrollIntoView?.({ block: "center" });
		chosen?.focus({ preventScroll: true });
	}
	headingsMenu.onkeydown = (event) => {
		const step =
			event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
		const items = [...headingsMenu.querySelectorAll("button")];
		if (!step || !items.length) return;
		event.preventDefault();
		items[
			(items.indexOf(document.activeElement as HTMLButtonElement) +
				step +
				items.length) %
				items.length
		]!.focus();
	};

	return {
		toggleHeadings,
		updateOutlineCurrent,
		scheduleOutline,
		stop: () => clearTimeout(outlineTimer),
	};
}
