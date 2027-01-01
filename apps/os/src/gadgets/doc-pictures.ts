import { Extension, type Editor } from "@tiptap/core";
import { NodeSelection, Plugin, TextSelection } from "@tiptap/pm/state";
import { editorIcon } from "./editor-icons";

export const chosenPicture = ({ state }: Pick<Editor, "state">) => {
	const { selection } = state;
	return selection instanceof NodeSelection &&
		selection.node.type.name === "image"
		? selection
		: undefined;
};

/** Put the caret in the caption under the chosen picture, and add one if needed. */
export function writeCaption(editor: Editor): boolean {
	const picture = chosenPicture(editor);
	if (!picture || !editor.isEditable) return false;
	const { tr, schema, doc } = editor.state;
	if (!doc.resolve(picture.to).nodeAfter?.attrs.caption)
		tr.insert(
			picture.to,
			schema.nodes.paragraph!.create({
				caption: true,
				textAlign: picture.node.attrs.textAlign,
			}),
		);
	const line = tr.doc.nodeAt(picture.to);
	// Adding it can be refused while suggesting; the text is then as it was.
	if (line)
		tr.setSelection(
			TextSelection.create(tr.doc, picture.to + 1 + line.content.size),
		);
	editor.view.dispatch(tr.scrollIntoView());
	editor.view.focus();
	return true;
}

/** The small bar above a chosen picture: where it stands, and its caption. */
export const DocPictures = Extension.create({
	name: "docPictures",
	addProseMirrorPlugins() {
		const editor = this.editor;
		return [
			new Plugin({
				view(view) {
					const bar = document.createElement("div");
					bar.className = "doc-picture-bar";
					bar.hidden = true;
					bar.setAttribute("role", "toolbar");
					bar.setAttribute("aria-label", "Picture");
					// The picture stays chosen while the bar is used.
					bar.onmousedown = (event) => event.preventDefault();
					const button = (label: string, run: () => unknown) => {
						const node = document.createElement("button");
						node.type = "button";
						node.title = label;
						node.setAttribute("aria-label", label);
						node.onclick = run;
						bar.append(node);
						return node;
					};
					const sides = (
						[
							["left", "Align left", "alignLeft"],
							["center", "Align center", "alignCenter"],
							["right", "Align right", "alignRight"],
						] as const
					).map(([side, label, icon]) => {
						const node = button(label, () => {
							const picture = chosenPicture(editor);
							if (!picture) return;
							const { tr, doc } = editor.state;
							const align = side === "left" ? null : side;
							tr.setNodeAttribute(picture.from, "textAlign", align);
							// Its caption goes with it.
							if (doc.resolve(picture.to).nodeAfter?.attrs.caption)
								tr.setNodeAttribute(picture.to, "textAlign", align);
							tr.setSelection(NodeSelection.create(tr.doc, picture.from));
							editor.view.dispatch(tr);
						});
						node.innerHTML = editorIcon(icon);
						return { side, node };
					});
					button("Caption", () => writeCaption(editor)).textContent = "Caption";
					const place = () => {
						const picture = editor.isEditable ? chosenPicture(view) : undefined;
						const dom = picture && view.nodeDOM(picture.from);
						const image =
							dom instanceof HTMLElement
								? (dom.querySelector("img") ?? dom)
								: undefined;
						bar.hidden = !image;
						if (!image) return;
						if (!bar.isConnected) view.dom.closest("main")?.append(bar);
						for (const { side, node } of sides)
							node.setAttribute(
								"aria-pressed",
								String((picture!.node.attrs.textAlign ?? "left") === side),
							);
						const box = image.getBoundingClientRect();
						bar.style.left = `${box.left + scrollX + box.width / 2}px`;
						bar.style.top = `${box.top + scrollY + 8}px`;
					};
					return {
						update: place,
						destroy: () => bar.remove(),
					};
				},
			}),
		];
	},
});
