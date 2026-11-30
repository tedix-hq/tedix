export const EDITOR_SAVE_STATUS =
	'<span class="editor-save-status" role="status" aria-label="Save status" hidden></span>';

export const EDITOR_SAVE_STATUS_CSS = `
.editor-save-status{display:inline-flex;flex:none;align-items:center;gap:6px;padding:0 6px;font-size:12px;line-height:1.4;white-space:nowrap;color:var(--tedix-muted-fg,GrayText)}
.editor-save-status[hidden]{display:none}
.editor-save-status::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--save-color,currentColor)}
.editor-save-status[data-state=saved]{--save-color:var(--tedix-success,light-dark(#1a7f37,#6bd58a))}
.editor-save-status[data-state=saving]{--save-color:var(--tedix-primary,Highlight)}
.editor-save-status[data-state=offline]{--save-color:var(--tedix-warning,light-dark(#815300,#f4c571))}
.editor-save-status[data-state=error]{color:var(--tedix-danger,light-dark(#c0262d,#ffacaa))}
`;

export function showEditorSaveStatus(
	element: HTMLElement,
	{
		active,
		dirty,
		saving,
		error,
	}: {
		active: boolean;
		dirty: boolean;
		saving: boolean;
		error?: string;
	},
) {
	element.hidden = !active;
	if (!active) return;
	const offline = !navigator.onLine;
	const state = offline
		? "offline"
		: error
			? "error"
			: dirty || saving
				? "saving"
				: "saved";
	const label = {
		offline: "Offline",
		error: "Not saved",
		saving: "Saving…",
		saved: "Saved",
	}[state];
	element.dataset.state = state;
	element.title = offline
		? dirty
			? "Offline. Changes are waiting to be saved."
			: "Offline. All changes saved."
		: error
			? `Not saved. ${error}`
			: state === "saved"
				? "All changes saved"
				: label;
	if (element.textContent !== label) element.textContent = label;
}
