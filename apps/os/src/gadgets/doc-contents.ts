import { Extension, type Editor } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import { documentHeadings } from "./doc-blocks";

/** The headings a table of contents lists: all but the document's title. */
const listed = (editor: Pick<Editor, "state">) =>
	documentHeadings(editor).filter(
		({ pos }) => editor.state.doc.nodeAt(pos)?.attrs.variant !== "title",
	);

/** Shows the headings in each table of contents, as they are now. */
export const DocContents = Extension.create({
	name: "docContents",
	addProseMirrorPlugins() {
		const editor = this.editor;
		const shown = new Set<HTMLElement>();
		let last = "";
		const draw = (nav: HTMLElement, headings = listed(editor)) => {
			nav.replaceChildren(
				...headings.map(({ level, label }, index) => {
					const link = document.createElement("a");
					link.href = "#";
					link.dataset.level = String(level);
					link.textContent = label;
					link.onclick = (event) => {
						event.preventDefault();
						const heading = listed(editor)[index];
						const dom = heading && editor.view.nodeDOM(heading.pos);
						if (dom instanceof HTMLElement)
							dom.scrollIntoView({
								behavior: matchMedia("(prefers-reduced-motion:reduce)").matches
									? "auto"
									: "smooth",
								block: "start",
							});
					};
					return link;
				}),
			);
			if (!headings.length) {
				const empty = document.createElement("p");
				empty.textContent = "Headings you add show up here.";
				nav.append(empty);
			}
		};
		return [
			new Plugin({
				props: {
					nodeViews: {
						tableOfContents() {
							const dom = document.createElement("nav");
							dom.className = "doc-contents";
							dom.contentEditable = "false";
							dom.setAttribute("aria-label", "Table of contents");
							shown.add(dom);
							draw(dom);
							return {
								dom,
								ignoreMutation: () => true,
								destroy: () => void shown.delete(dom),
							};
						},
					},
				},
				view: () => ({
					update(view, before) {
						if (!shown.size || view.state.doc.eq(before.doc)) return;
						// The editor itself still has the text from before this change.
						const headings = listed(view);
						const now = JSON.stringify(
							headings.map(({ level, label }) => [level, label]),
						);
						if (now === last) return;
						last = now;
						for (const nav of shown) draw(nav, headings);
					},
				}),
			}),
		];
	},
});
