import { germanCopy } from "@/shared/os-copy-de";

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

let told = false;
/** The page around the file keeps it until its last changes are saved. */
function tellUnsaved(unsaved: boolean) {
	if (unsaved === told) return;
	told = unsaved;
	window.parent.postMessage(
		{ jsonrpc: "2.0", method: "tedix/unsaved", params: { unsaved } },
		"*",
	);
}

export function showEditorSaveStatus(
	element: HTMLElement,
	{
		active,
		dirty,
		saving,
		error,
		unsaved = dirty || saving,
	}: {
		active: boolean;
		dirty: boolean;
		saving: boolean;
		error?: string;
		/** This person's own changes, when that is not the same as `dirty`. */
		unsaved?: boolean;
	},
) {
	tellUnsaved(active && unsaved);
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
	const waiting = dirty || saving;
	const offlineLabel =
		unsaved || error
			? germanCopy("Offline, not saved", "Offline, nicht gespeichert")
			: germanCopy("Offline, saved", "Offline, gespeichert");
	const label = {
		// A phone has no tooltip, so the words themselves say what is kept.
		offline: waiting
			? germanCopy("Offline, saves later", "Offline, speichert später")
			: offlineLabel,
		error: germanCopy("Not saved", "Nicht gespeichert"),
		saving: germanCopy("Saving…", "Speichert …"),
		saved: germanCopy("Saved", "Gespeichert"),
	}[state];
	element.dataset.state = state;
	element.title = offline
		? waiting
			? germanCopy(
					"Offline. Changes are kept in this browser and saved when you are back online.",
					"Offline. Änderungen bleiben in diesem Browser und werden gespeichert, sobald du wieder online bist.",
				)
			: offlineLabel
		: error
			? germanCopy(`Not saved. ${error}`, `Nicht gespeichert. ${error}`)
			: state === "saved"
				? germanCopy("All changes saved", "Alle Änderungen gespeichert")
				: label;
	if (element.textContent !== label) element.textContent = label;
}
