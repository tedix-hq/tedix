import { Extension } from "@tiptap/core";
import type { Node as DocNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { germanCopy } from "../shared/os-copy-de";
import type { DocSourceTask } from "../lib/doc-task-draft";
import type { Editor } from "./doc-engine";
import { checklistTaskTitle } from "./doc-task-rows";

type TaskProgress = {
	tasks: readonly DocSourceTask[];
	openTask: (id: string) => void;
};

type TaskProgressState = {
	progress?: TaskProgress;
	decorations: DecorationSet;
};
const progressKey = new PluginKey<TaskProgressState>("taskProgress");

function decorate(doc: DocNode, { tasks, openTask }: TaskProgress) {
	if (!tasks.length) return DecorationSet.empty;
	const byTitle = new Map<string, DocSourceTask | null>();
	for (const task of tasks) {
		const title = task.title.replace(/\s+/gu, " ").trim();
		byTitle.set(title, byTitle.has(title) ? null : task);
	}
	const rows = new Map<string, number | null>();
	doc.descendants((node, pos) => {
		const title = checklistTaskTitle(node);
		if (title && byTitle.has(title))
			rows.set(
				title,
				rows.has(title) ? null : pos + 1 + node.firstChild!.nodeSize,
			);
	});
	const decorations: Decoration[] = [];
	for (const [title, pos] of rows) {
		const task = byTitle.get(title);
		if (pos === null || !task) continue;
		decorations.push(
			Decoration.widget(
				pos,
				() => {
					const button = document.createElement("button");
					button.type = "button";
					button.className = "doc-task-progress";
					button.textContent = germanCopy(
						`Task: ${task.status}`,
						`Aufgabe: ${task.status}`,
					);
					button.setAttribute(
						"aria-label",
						`${task.title} · ${button.textContent}`,
					);
					button.addEventListener("click", () => openTask(task.id));
					return button;
				},
				{
					key: JSON.stringify(task),
					side: -1,
					stopEvent: () => true,
					ignoreSelection: true,
				},
			),
		);
	}
	return DecorationSet.create(doc, decorations);
}

/** Source task links live in the view, outside the saved and exported document. */
export const DocTaskProgress = Extension.create({
	name: "taskProgress",
	addProseMirrorPlugins() {
		return [
			new Plugin<TaskProgressState>({
				key: progressKey,
				state: {
					init: () => ({ decorations: DecorationSet.empty }),
					apply(tr, value) {
						const next: TaskProgress | undefined = tr.getMeta(progressKey);
						const progress = next ?? value.progress;
						if (!progress || (!next && !tr.docChanged)) return value;
						return { progress, decorations: decorate(tr.doc, progress) };
					},
				},
				props: {
					decorations: (state) => progressKey.getState(state)?.decorations,
				},
			}),
		];
	},
});

export function showTaskProgress(editor: Editor, progress: TaskProgress) {
	editor.view.dispatch(editor.state.tr.setMeta(progressKey, progress));
}
