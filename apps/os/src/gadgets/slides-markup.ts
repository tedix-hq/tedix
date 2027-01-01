import type { OsPresentationElementType } from "@tedix/api-contract/schemas/os-output-presentation";
import { OS_SLIDE_MAX_TEXT_CHARS } from "@tedix/api-contract/utils/os-output-limits";
import type { SlideAlignMode } from "../lib/slide-element-actions";
import { EDITOR_ICON_CSS, editorIcon, type EditorIcon } from "./editor-icons";
import { editorChrome } from "./editor-locale";
import {
	EDITOR_SAVE_STATUS,
	EDITOR_SAVE_STATUS_CSS,
} from "./editor-save-status";
import { OFFICE_FIGURE_CSS } from "./office-figure-style";
import { ELEMENT_NAMES } from "./slides-context";
import { SLIDES_CSS } from "./slides-style";
import { EXPORTS } from "./slides-export";

/** Stylesheet for the editor shell, added to the page when it mounts. */
export const SLIDES_STYLE_TEXT =
	EDITOR_ICON_CSS + SLIDES_CSS + EDITOR_SAVE_STATUS_CSS + OFFICE_FIGURE_CSS;

const INSERT_GROUPS: OsPresentationElementType[][] = [
	["text", "title", "subtitle", "bullet", "sectionLabel", "label", "tonePill"],
	["table", "shape", "card", "box", "arrow", "divider"],
	["image", "svg", "logo"],
];
const ALIGN_GROUPS: ReadonlyArray<ReadonlyArray<[SlideAlignMode, string]>> = [
	[
		["left", "Align left"],
		["center", "Align centres"],
		["right", "Align right"],
	],
	[
		["top", "Align top"],
		["middle", "Align middles"],
		["bottom", "Align bottom"],
	],
	[
		["distribute-horizontal", "Distribute horizontally"],
		["distribute-vertical", "Distribute vertically"],
	],
];

const glyph = (path: string) =>
	`<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
const GLYPHS = {
	more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
	format: "M2.5 5h5M11 5h2.5M2.5 11H5M8.5 11h5M9 3.5v3M6.5 9.5v3",
	addSlide: "M2.5 3.5h11v9h-11zM8 6v4M6 8h4",
	caret: "M5 6.5 8 9.5l3-3",
	insert: "M6.5 3v7M3 6.5h7M12 11l1.5 1.5L15 11",
	previous: "M10 3.5 5.5 8l4.5 4.5",
	next: "M6 3.5 10.5 8 6 12.5",
	close: "M4 4l8 8M12 4l-8 8",
};

const SLIDES_CHROME_DE = {
	Slide: "Folie",
	Slides: "Folien",
	"Slides gadget": "Folieneditor",
	"Slide tools": "Folienwerkzeuge",
	"Save status": "Speicherstatus",
	"Move slide earlier": "Folie nach vorn verschieben",
	"Move slide later": "Folie nach hinten verschieben",
	"Skip slide": "Folie überspringen",
	"Show slide": "Folie zeigen",
	Undo: "Rückgängig",
	Redo: "Wiederholen",
	"New slide": "Neue Folie",
	"New slide layout": "Layout für neue Folie",
	Insert: "Einfügen",
	"Search elements": "Elemente suchen",
	Title: "Titel",
	Subtitle: "Untertitel",
	Table: "Tabelle",
	Shape: "Form",
	Image: "Bild",
	Arrow: "Pfeil",
	Divider: "Trennlinie",
	Line: "Linie",
	"Sheet chart": "Tabellendiagramm",
	"Upload image": "Bild hochladen",
	Duplicate: "Duplizieren",
	Delete: "Löschen",
	"Send backward": "Eine Ebene nach hinten",
	"Bring forward": "Eine Ebene nach vorn",
	"Align and distribute": "Ausrichten und verteilen",
	"Align left": "Links ausrichten",
	"Align centres": "Horizontal zentrieren",
	"Align right": "Rechts ausrichten",
	"Align top": "Oben ausrichten",
	"Align middles": "Vertikal zentrieren",
	"Align bottom": "Unten ausrichten",
	"Distribute horizontally": "Horizontal verteilen",
	"Distribute vertically": "Vertikal verteilen",
	"Slide position": "Folienposition",
	"Previous slide": "Vorherige Folie",
	"Go to slide": "Zu Folie wechseln",
	"Next slide": "Nächste Folie",
	"Zoom out": "Verkleinern",
	Fit: "Einpassen",
	"Zoom to fit": "An Ansicht anpassen",
	"Zoom in": "Vergrößern",
	Edit: "Bearbeiten",
	Present: "Präsentieren",
	More: "Mehr",
	"Check figures against a sheet": "Zahlen mit einer Tabelle abgleichen",
	"Brand and layouts": "Design und Layouts",
	"Speaker view": "Referentenansicht",
	"Find and replace": "Suchen und ersetzen",
	"Copy slides": "Folien kopieren",
	"Hide slide list": "Folienliste ausblenden",
	"Keyboard shortcuts": "Tastenkürzel",
	"Find in presentation": "In Präsentation suchen",
	"Previous match": "Vorheriger Treffer",
	"Next match": "Nächster Treffer",
	"Close find and replace": "Suche schließen",
	"Replace with": "Ersetzen durch",
	Replace: "Ersetzen",
	"Replace all": "Alle ersetzen",
	"Search slides": "Folien suchen",
	"Slide canvas": "Folienfläche",
	"Paste from Sheet": "Aus Tabelle einfügen",
	Linked: "Verknüpft",
	"Just this once": "Nur einmal",
	Cancel: "Abbrechen",
	"Linked to Sheet": "Mit Tabelle verknüpft",
	"Refresh links": "Verknüpfungen aktualisieren",
	"Speaker notes": "Vortragsnotizen",
	"Slide and element properties": "Folien- und Elementeigenschaften",
	Layers: "Ebenen",
	"Insert table": "Tabelle einfügen",
	"Paste cells copied from a spreadsheet": "Kopierte Tabellenzellen einfügen",
	"Insert a Sheet chart": "Tabellendiagramm einfügen",
	"If the numbers change, select the chart on the slide and choose Refresh chart. Slide text and speaker notes stay as written.":
		"Wenn sich die Zahlen ändern, wähle das Diagramm auf der Folie und dann „Diagramm aktualisieren“. Folientext und Vortragsnotizen bleiben unverändert.",
	"Anyone who can view this slide can see the chart. Inserting it does not share the Sheet.":
		"Wer diese Folie sehen kann, sieht auch das Diagramm. Die Tabelle selbst wird nicht freigegeben.",
	"Sheet file": "Tabellendatei",
	Chart: "Diagramm",
	"Insert chart": "Diagramm einfügen",
	Close: "Schließen",
	Presentation: "Präsentation",
	"Exit presentation": "Präsentation beenden",
};

/** The editor shell: toolbar, slide list, canvas, inspector and presenter. */
export function slidesShellHtml(mac: boolean) {
	const keys = (key: string, shift = false) =>
		mac ? `${shift ? "⇧" : ""}⌘${key}` : `Ctrl+${shift ? "Shift+" : ""}${key}`;
	const tool = (
		id: string,
		label: string,
		icon: string,
		shortcut = "",
		attrs = "",
	) =>
		`<button id="${id}" class="icon" title="${label}${shortcut ? ` (${shortcut})` : ""}" aria-label="${label}" ${attrs}>${icon}</button>`;
	const icon = (name: EditorIcon) => editorIcon(name);
	const divider = '<span class="bar-divider" aria-hidden="true"></span>';
	const slideMenu = `<span class="slides-menu-anchor"><button id="slide-menu-toggle" class="ghost" aria-haspopup="menu" aria-expanded="false">Slide</button><div class="slides-menu" id="slide-menu" role="menu" aria-label="Slide" hidden><button id="move-slide-earlier" role="menuitem">Move slide earlier</button><button id="move-slide-later" role="menuitem">Move slide later</button><hr><button id="skip-slide" role="menuitem">Skip slide</button><button id="show-slide" role="menuitem">Show slide</button></div></span>`;
	return editorChrome(
		`<main class="slides-app" aria-label="Slides gadget" data-loading>
<header class="slides-bar"><div class="slides-bar-left"><h1>Slides</h1>${EDITOR_SAVE_STATUS}</div>
<div class="slides-bar-tools" role="toolbar" aria-label="Slide tools">${tool("undo", "Undo", icon("undo"), keys("Z"))}${tool("redo", "Redo", icon("redo"), keys("Z", true))}${divider}${tool("add-slide", "New slide", glyph(GLYPHS.addSlide))}<span class="slides-menu-anchor">${tool("layouts", "New slide layout", glyph(GLYPHS.caret), "", 'aria-haspopup="menu" aria-expanded="false"')}<div class="slides-menu" id="layout-menu" role="menu" aria-label="New slide layout" hidden></div></span>${slideMenu}<span class="slides-menu-anchor">${tool("insert", "Insert", glyph(GLYPHS.insert), "", 'aria-haspopup="menu" aria-expanded="false"')}<div class="slides-menu" id="insert-menu" role="menu" aria-label="Insert" hidden><input type="search" class="slides-menu-search" placeholder="Search elements" aria-label="Search elements" autocomplete="off">${INSERT_GROUPS.map(
			(group) =>
				group
					.map(
						(type) =>
							`<button role="menuitem" ${type === "table" ? 'id="insert-table"' : `data-insert="${type}"`}>${ELEMENT_NAMES[type]}</button>`,
					)
					.join(""),
		).join(
			"<hr>",
		)}<button data-insert="arrow" data-line role="menuitem">Line</button><button id="insert-sheet-chart" role="menuitem">Sheet chart</button></div></span>${tool("upload", "Upload image", icon("image"))}${divider}${tool("duplicate-element", "Duplicate", icon("copy"), keys("D"))}${tool("delete-element", "Delete", icon("trash"), "Delete")}${tool("backward", "Send backward", icon("back"))}${tool("forward", "Bring forward", icon("front"))}<span class="slides-menu-anchor">${tool("align", "Align and distribute", icon("alignLeft"), "", 'aria-haspopup="menu" aria-expanded="false"')}<div class="slides-menu" id="align-menu" role="menu" aria-label="Align and distribute" hidden>${ALIGN_GROUPS.map(
			(group) =>
				group
					.map(
						([mode, label]) =>
							`<button role="menuitem" data-align="${mode}">${label}</button>`,
					)
					.join(""),
		).join("<hr>")}</div></span></div>
<div class="slides-bar-right"><span class="slides-counter" role="group" aria-label="Slide position"><button id="slide-previous" class="ghost" aria-label="Previous slide" title="Previous slide (←)">${glyph(GLYPHS.previous)}</button><span class="slides-menu-anchor"><button id="slide-count" class="ghost" aria-haspopup="menu" aria-expanded="false" title="Go to slide">1 / 1</button><div class="slides-menu" id="goto-menu" role="menu" aria-label="Go to slide" hidden></div></span><button id="slide-next" class="ghost" aria-label="Next slide" title="Next slide (→)">${glyph(GLYPHS.next)}</button></span><span class="slides-zoom" role="group" aria-label="Zoom"><button id="zoom-out" class="ghost" title="Zoom out (${keys("−")})" aria-label="Zoom out">−</button><button id="zoom-fit" class="ghost" title="Fit (${keys("0")})" aria-label="Zoom to fit">Fit</button><button id="zoom-in" class="ghost" title="Zoom in (${keys("+")})" aria-label="Zoom in">+</button></span><button id="mode" class="ghost" title="Edit (E)" aria-pressed="false" hidden>Edit</button><button id="format" class="ghost" title="Format (Enter)" aria-expanded="false" aria-controls="slides-inspector">${glyph(GLYPHS.format)} Format</button><button id="present" class="ghost primary">${icon("play")} Present</button><span class="slides-menu-anchor">${tool("more", "More", glyph(GLYPHS.more), "", 'aria-haspopup="menu" aria-expanded="false"')}<div class="slides-menu end" id="more-menu" role="menu" aria-label="More" hidden><button role="menuitem" id="check-figures" hidden>Check figures against a sheet</button>${EXPORTS.map(
			([format, name]) =>
				`<button role="menuitem" data-export="${format}">Download as ${name}</button>`,
		).join(
			"",
		)}<hr><button role="menuitem" id="deck-brand">Brand and layouts</button><button role="menuitem" id="speaker">Speaker view</button><button role="menuitem" id="show-find">Find and replace</button><button role="menuitem" id="copy-slides">Copy slides</button><button role="menuitem" id="toggle-rail">Hide slide list</button><button role="menuitem" id="show-shortcuts">Keyboard shortcuts</button></div></span></div></header>
<section class="slides-find" id="slides-find" role="search" aria-label="Find and replace" hidden>
<div><input id="find-text" aria-label="Find in presentation" placeholder="Find in presentation" autocomplete="off"><button type="button" id="find-previous" aria-label="Previous match">↑</button><button type="button" id="find-next" aria-label="Next match">↓</button><button type="button" id="close-find" aria-label="Close find and replace">×</button></div>
<div id="replace-row"><input id="replace-text" aria-label="Replace with" placeholder="Replace with" autocomplete="off"><button type="button" id="replace-one">Replace</button><button type="button" id="replace-all">Replace all</button></div>
<span id="find-count" role="status"></span></section>
<div class="slides-updates" role="status" aria-live="polite"></div>
<div class="slides-layout"><aside class="slides-rail"><div class="slides-rail-search"><input type="search" id="slide-search" placeholder="Search slides" aria-label="Search slides" autocomplete="off"><span id="slide-matches" class="slides-sr" role="status" aria-live="polite"></span></div><nav aria-label="Slides"><div class="slides-skeleton"></div><div class="slides-skeleton"></div><div class="slides-skeleton"></div></nav></aside>
<section class="slides-workspace"><div class="slides-status" role="status" aria-live="polite"></div><div class="slides-canvas"><div class="slides-stage" tabindex="0" aria-label="Slide canvas" aria-describedby="slides-help"></div></div><p class="slides-sr" id="slides-help"></p><div class="slides-sheet-bar" id="sheet-paste" role="group" aria-label="Paste from Sheet" hidden><span>Paste from Sheet</span><button id="paste-linked" type="button">Linked</button><button id="paste-once" type="button">Just this once</button><button id="cancel-sheet-paste" type="button">Cancel</button></div><div class="slides-sheet-bar" id="sheet-links" hidden><span>Linked to Sheet</span><span id="sheet-link-details" role="status"></span><button id="refresh-sheet-links" type="button">Refresh links</button></div><label class="slides-notes"><span class="slides-sr">Speaker notes</span><textarea id="notes" maxlength="${OS_SLIDE_MAX_TEXT_CHARS}" placeholder="Speaker notes"></textarea></label></section>
<aside class="slides-inspector" id="slides-inspector" aria-label="Slide and element properties" data-open="false"><div class="slides-inspector-body"><div id="properties"></div><h2>Layers</h2><div id="layers"></div></div></aside></div>
<input type="file" id="image-file" accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml" hidden>
<dialog id="slide-table" aria-labelledby="slide-table-title"><form>
<h2 id="slide-table-title">Insert table</h2>
<label id="slide-table-source-label">Paste cells copied from a spreadsheet<textarea id="slide-table-source" rows="5"></textarea></label>
<div id="slide-table-cells" hidden></div>
<p id="slide-table-error" role="status"></p>
<div class="slides-table-actions"><button type="button" id="cancel-table">Cancel</button><button type="submit" id="save-table">Insert table</button></div>
</form></dialog>
<dialog id="sheet-chart-picker" class="slides-shortcuts-card slides-chart-picker" aria-labelledby="sheet-chart-title"><h2 id="sheet-chart-title">Insert a Sheet chart</h2><p>If the numbers change, select the chart on the slide and choose Refresh chart. Slide text and speaker notes stay as written.</p><p>Anyone who can view this slide can see the chart. Inserting it does not share the Sheet.</p><label>Sheet file<select id="sheet-chart-file"></select></label><label>Chart<select id="sheet-chart-choice"></select></label><p id="sheet-chart-status" role="status"></p><div class="slides-chart-actions"><button type="button" id="cancel-sheet-chart">Cancel</button><button type="button" id="add-sheet-chart">Insert chart</button></div></dialog>
<section class="slides-shortcuts" id="shortcuts" role="dialog" aria-modal="true" aria-labelledby="shortcuts-title" tabindex="-1" hidden><div class="slides-shortcuts-card"><h2 id="shortcuts-title">Keyboard shortcuts</h2><dl>${[
			["Move between slides", "← → Space Page Up Page Down Home End"],
			["Present", "F"],
			["Find text", keys("H", true)],
			[
				"Comment on the selected element or the slide",
				mac ? "⌥⌘M" : "Ctrl+Alt+M",
			],
			["Hide or show the slide list", keys("\\")],
			["Show these shortcuts", keys("/")],
			["Deselect, close", "Esc"],
		]
			.map(([what, key]) => `<dt>${what}</dt><dd>${key}</dd>`)
			.join("")}</dl><dl id="slides-editing-shortcuts" hidden>${[
			["New slide", keys("M")],
			["Move the slide chosen in the list", mac ? "⌥↑ ⌥↓" : "Alt+↑ Alt+↓"],
			["Select all elements on the canvas", keys("A")],
			["Insert an element", "/"],
			["Move the selected element", "Arrow keys, Shift for 10 pixels"],
			["Write in the selected text", "Double-click or F2"],
			["Indent or outdent a bullet while writing", "Tab / Shift+Tab"],
			["Format the selected element", "Enter"],
			["Larger or smaller text", `${keys(".", true)} ${keys(",", true)}`],
			[
				"Copy, cut, paste, duplicate",
				`${keys("C")} ${keys("X")} ${keys("V")} ${keys("D")}`,
			],
			["Delete the selected element", "Delete"],
			["Undo, redo", `${keys("Z")} ${keys("Z", true)}`],
			["Replace text", keys("H", true)],
			[
				"Copy and paste selected slides",
				`${keys("C")} ${keys("V")} · Shift-click for a range`,
			],
		]
			.map(([what, key]) => `<dt>${what}</dt><dd>${key}</dd>`)
			.join(
				"",
			)}</dl><button type="button" id="close-shortcuts">Close</button></div></section>
<section id="presenter" hidden tabindex="-1" aria-label="Presentation"><div class="slides-present-stage"></div><div class="slides-present-pill" id="position" role="status" aria-live="polite"></div><div class="slides-present-controls">${tool("previous", "Previous slide", glyph(GLYPHS.previous), "←")}${tool("next", "Next slide", glyph(GLYPHS.next), "→")}${tool("exit", "Exit presentation", glyph(GLYPHS.close), "Esc")}</div></section></main>`,
		SLIDES_CHROME_DE,
	);
}
