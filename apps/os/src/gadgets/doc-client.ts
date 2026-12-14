import {
	createDocEngine,
	landedRanges,
	showLanded,
	retryLinkedImages,
	blocksFromRichText,
	moveDocumentBlock,
	applyDocumentStyle,
	currentDocumentStyle,
	type Editor,
} from "./doc-engine";
import {
	blockSelectionKey,
	blockSelectionPlugin,
	documentHeadings,
} from "./doc-blocks";
import { duplicateDocumentBlock } from "@/lib/document-formatting";
import type {
	OsOutputContent,
	OsRichTextDocument,
	OsRichTextNode,
} from "@tedix/api-contract/schemas/os-output-content";
import {
	documentColorCss,
	migrateDocumentColors,
} from "@tedix/api-contract/utils/os-document";
import {
	mergeOutputContent,
	type OutputMergePreference,
} from "@tedix/api-contract/utils/output-merge";
import { createDocSlashMenu } from "./doc-slash-menu";
import { createDocExport } from "./doc-export";
import { createDocTables } from "./doc-tables";
import { mountDocBlockHandles } from "./doc-block-handles";
import { mountDocToolbar } from "./doc-toolbar";
import {
	EDITOR_SAVE_STATUS,
	EDITOR_SAVE_STATUS_CSS,
	showEditorSaveStatus,
} from "./editor-save-status";
import { lastingSaveFailure } from "../lib/save-failure";
import { createOutputSync } from "../lib/output-sync";
import { fileToStoredImage } from "../lib/image-downscale";
import {
	createLandedChanges,
	landedDelay,
	savedByAgent,
	watchForInput,
	LANDED_SHOWN_MS,
	LANDED_UNDO_MS,
} from "../lib/landed-changes";

type DocumentContent = Extract<OsOutputContent, { kind: "document" }>;
type Context = {
	workspaceId: string;
	role: string;
	settings: { slot: string };
	grants: { slot: string; operations: string[] }[];
};
type Saved = {
	output: { id: string; title: string; workspaceId: string; kind: string };
	revision: { revision: number; content: DocumentContent };
};
type Draft = { revision: number; content: DocumentContent };
type DocNode = Editor["state"]["doc"];
type Action = [label: string, run: () => void];
type DocPopover = {
	pop: HTMLElement;
	owner?: HTMLElement;
	kind: "menu" | "dialog" | "slash";
	content?: HTMLElement;
	onClose?: (restoreFocus: boolean) => void;
};
export type DocPopovers = {
	showPop: (
		popover: DocPopover,
		position?: { left: number; top: number; alignRight?: boolean },
	) => void;
	closePop: (pop: HTMLElement, restoreFocus?: boolean) => void;
	isPopOpen: (pop: HTMLElement) => boolean;
};
export interface DocClientBridge {
	call<T = unknown>(method: string, args?: unknown): Promise<T>;
}

/**
 * A save sends only the changed blocks, so it follows a short pause in typing
 * and never waits long while someone keeps typing. A failed save that may
 * pass is tried again quickly at first, then less and less often, and is
 * mentioned only once it has kept failing for a while.
 */
const SAVE_IDLE_MS = 220,
	SAVE_MAX_MS = 1200,
	SAVE_RETRY_MS = 40,
	SAVE_RETRY_MAX_MS = 10_000,
	SAVE_QUIET_RETRIES = 8;

const DEFAULT_HIGHLIGHT = "palette:yellow";
const css = `:root{--ease:cubic-bezier(.2,.8,.2,1);--fg:var(--tedix-fg,CanvasText);--danger:var(--tedix-danger,light-dark(#c0262d,#ffacaa));--bg:var(--tedix-bg,Canvas);--pri:var(--tedix-primary,Highlight);--mut:var(--tedix-muted-fg,GrayText);--hov:color-mix(in srgb,var(--fg) 5.5%,var(--bg));--act:color-mix(in srgb,var(--fg) 8.5%,var(--bg));--line:color-mix(in srgb,var(--fg) 8%,transparent);--edge:color-mix(in srgb,var(--fg) 15%,transparent);--card:var(--tedix-surface,var(--bg));font:14px var(--tedix-font,system-ui,sans-serif);color:var(--fg);scrollbar-width:thin;scrollbar-color:var(--edge) transparent}*{box-sizing:border-box}body{margin:0;padding:0!important;background:var(--bg)}button,input,select{font:inherit;color:inherit}[hidden]{display:none!important}:focus-visible{outline:2px solid var(--pri);outline-offset:1px}.doc-top{position:sticky;top:0;z-index:3;display:flex;align-items:center;background:var(--bg);border-bottom:1px solid transparent;transition:border-color .12s}.doc-top[data-scrolled]{border-color:var(--line)}.doc-toolbar{flex:1;min-width:0;display:flex;align-items:center;gap:2px;flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;padding:6px 6px 6px 10px;background:var(--bg)}.doc-toolbar>*{flex:none}.doc-table{display:contents}.doc-toolbar button,.doc-toolbar select,.doc-menu button,.doc-status button{height:29px;min-width:29px;display:inline-grid;place-items:center;padding:0 6px;border:0;border-radius:6px;background:none;cursor:pointer;transition:background .12s var(--ease),transform .12s var(--ease)}:is(button,select):hover:not(:disabled){background:var(--hov)}button:active:not(:disabled){background:var(--act);transform:scale(.94)}:is(button,select):disabled{opacity:.38;cursor:default}button[aria-pressed=true]{background:var(--act);color:var(--pri)}.doc-sep{flex:none;width:1px;height:16px;margin:0 5px;background:var(--edge)}.doc-readonly{padding:0 8px;font-size:12px;color:var(--mut)}.doc-toolbar .doc-more{margin-left:auto;position:sticky;right:0;background:var(--bg)}.doc-page{max-width:calc(700px + 2*clamp(20px,5.5vw,52px));margin:0 auto;padding:22px clamp(20px,5.5vw,52px) min(40vh,300px)}.doc-skel{animation:doc-fade .3s .25s both}.doc-skel i{display:block;height:12px;margin-bottom:15px;border-radius:6px;background:var(--act)}.doc-skel i:first-child{width:45%;height:26px;margin-bottom:24px}.doc-skel i:last-child{width:60%}@keyframes doc-fade{from{opacity:0}}@keyframes doc-in{from{opacity:0;transform:scale(.96)}}.doc-status,.doc-link,.doc-menu{position:fixed;background:var(--card);border:1px solid var(--edge);box-shadow:0 6px 22px #0002;animation:doc-in .16s var(--ease)}.doc-status{top:48px;right:12px;z-index:4;max-width:min(380px,calc(100% - 24px));display:flex;flex-wrap:wrap;gap:4px 8px;align-items:center;padding:5px 11px;border-radius:14px;font-size:12px;line-height:1.45;color:var(--mut)}.doc-status:empty{display:none}.doc-status[data-error=true]{color:var(--danger)}.doc-status button{height:24px;color:var(--fg);background:var(--hov)}.doc-link,.doc-menu{z-index:5;padding:5px;border-radius:10px;transform-origin:0 0}.doc-link{display:flex;gap:4px}.doc-link input{width:min(250px,60vw);height:29px;padding:0 8px;border:0;border-radius:6px;background:var(--hov)}.doc-link button{height:29px;padding:0 10px;border:0;border-radius:6px;background:var(--pri);color:var(--tedix-on-primary,HighlightText);cursor:pointer}.doc-menu{display:grid;min-width:180px}.doc-menu button{justify-content:start;padding:0 9px}.doc-menu div{display:flex;gap:2px}.doc-slash{width:272px;max-height:min(320px,60vh);overflow-y:auto}.doc-slash button{display:flex;gap:10px;align-items:center;height:auto!important;padding:5px 8px!important}.doc-tile{flex:none;display:grid;place-items:center;width:30px;height:30px;border-radius:7px;background:var(--bg);box-shadow:inset 0 0 0 1px var(--line);color:color-mix(in srgb,var(--fg) 72%,transparent);font-size:12px;font-weight:600}.doc-mi{flex:1}.doc-md{font:11.5px var(--tedix-font-mono,ui-monospace,monospace);color:var(--mut)}.doc-mempty{padding:10px;color:var(--mut)}.doc-table-grid{display:grid!important;grid-template-columns:repeat(8,16px);gap:3px;padding:6px;outline:0}.doc-table-grid i{width:16px;height:16px;border-radius:3px;box-shadow:inset 0 0 0 1px var(--edge);cursor:pointer}.doc-table-grid i.on{background:color-mix(in srgb,var(--pri) 22%,transparent);box-shadow:inset 0 0 0 1px var(--pri)}.doc-table-picker p{margin:2px 6px;font-size:12px;color:var(--mut);text-align:center}.doc-table-picker .doc-table-title{font-weight:550;text-align:left}.doc-table-pill{position:absolute;z-index:2;display:grid;place-items:center;padding:0;border:1px solid var(--edge);border-radius:6px;background:var(--card);color:var(--mut);font-size:11px;line-height:1;cursor:pointer}.doc-table-pill.col{width:24px;height:12px}.doc-table-pill.row{width:12px;height:24px}.doc-table-pill:hover{color:var(--fg);border-color:var(--pri)}.doc-table-add{position:absolute;z-index:1;display:grid;place-items:center;padding:0;border:0;border-radius:4px;background:var(--hov);color:var(--mut);opacity:0;transition:opacity .12s;cursor:pointer}.doc-table-add.row{height:14px}.doc-table-add.col{width:14px}.doc-table-add:hover{opacity:1;color:var(--fg)}.doc-table-menu .doc-danger{color:var(--danger)}.doc-gutter{position:absolute;z-index:2;display:flex;gap:1px;opacity:0;transition:opacity .14s}.doc-gutter.on{opacity:1}.doc-gutter button{display:grid;place-items:center;width:22px;height:24px;padding:0;border:0;border-radius:5px;background:none;color:color-mix(in srgb,var(--fg) 35%,transparent);cursor:pointer}.doc-gutter .doc-handle{width:18px;cursor:grab}.doc-gutter button:hover{background:var(--hov);color:var(--fg)}.doc-grip-hover{background:color-mix(in srgb,var(--pri) 6%,transparent);border-radius:6px}.doc-drop{position:absolute;z-index:2;height:2px;border-radius:1px;background:var(--pri);pointer-events:none}.doc-drop:before{content:"";position:absolute;left:-8px;top:-3px;width:8px;height:8px;border-radius:50%;box-sizing:border-box;border:2px solid var(--pri);background:var(--bg)}.doc-ghost{position:fixed;z-index:6;max-height:240px;overflow:hidden;padding:4px 10px;border-radius:10px;background:var(--card);box-shadow:0 10px 30px #0003;opacity:.96;pointer-events:none;-webkit-mask-image:linear-gradient(#000 80%,transparent);mask-image:linear-gradient(#000 80%,transparent)}.doc-ghost>*{margin:0!important}.doc-ghost-count{position:absolute;top:6px;right:8px;min-width:20px;height:20px;padding:0 6px;border-radius:10px;background:var(--pri);color:var(--tedix-on-primary,HighlightText);font-size:11px;line-height:20px;text-align:center}.doc-dragging{opacity:.28;transition:opacity .16s}.doc-block-selected{background:color-mix(in srgb,var(--pri) 12%,transparent);border-radius:6px}.doc-block-menu{width:252px}.doc-block-menu p{margin:4px 9px 2px;font-size:11px;color:var(--mut)}.doc-turn{display:grid!important;grid-template-columns:repeat(5,1fr);gap:4px;padding:4px}.doc-turn button{height:36px!important;justify-content:center!important;font-size:12px;font-weight:600;box-shadow:inset 0 0 0 1px var(--line)}.doc-turn button[aria-current=true]{color:var(--pri);box-shadow:inset 0 0 0 1.5px var(--pri)}.doc-block-menu button:not(.doc-turn button){display:flex!important;justify-content:space-between!important;gap:12px}.doc-block-menu kbd{font:inherit;font-size:11.5px;color:var(--mut)}.doc-block-menu .doc-danger:hover{background:color-mix(in srgb,var(--danger) 12%,transparent);color:var(--danger)}.doc-colors{width:248px;padding:4px 8px 10px}.doc-colors p{margin:0;padding:7px 2px 5px;font-size:11.5px;font-weight:550;color:var(--mut)}.doc-swatches{display:grid!important;grid-template-columns:repeat(5,1fr);gap:6px;padding:0 2px}.doc-menu .doc-swatch{aspect-ratio:1;width:auto;height:auto!important;min-width:0;padding:0;border:0;border-radius:8px;display:flex;align-items:center;justify-content:center;font-weight:620;font-size:14px;background:var(--bg);box-shadow:inset 0 0 0 1px var(--line);transition:transform .12s var(--ease),box-shadow .12s var(--ease)}.doc-menu .doc-swatch:hover{transform:scale(1.07)}.doc-menu .doc-swatch.on{box-shadow:inset 0 0 0 1px var(--line),0 0 0 2px var(--card),0 0 0 3.5px var(--pri)}.doc-menu .doc-swatch.none{background:linear-gradient(135deg,transparent calc(50% - .75px),var(--mut) calc(50% - .75px),var(--mut) calc(50% + .75px),transparent calc(50% + .75px)),var(--bg)}.doc-paint{position:relative;display:grid;place-items:center;width:22px;height:22px}.doc-paint svg{position:relative}.doc-paint-fill{position:absolute;inset:2px 1px;border-radius:5px;background:var(--paint-fill,transparent)}.doc-paint-bar{position:absolute;left:4px;right:4px;bottom:1px;height:2.5px;border-radius:2px;background:var(--paint-text,transparent)}.doc-keys{position:fixed;inset:0;z-index:80;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(12,12,16,.28);backdrop-filter:blur(3px)}.doc-sheet{width:min(620px,100%);max-height:min(78vh,680px);overflow-y:auto;padding:22px 24px 18px;background:var(--card);border-radius:14px;box-shadow:0 12px 40px #0003}.doc-sheet h2{margin:0 0 4px;font-size:15px;font-weight:620}.doc-sheet .doc-sub{margin:0 0 16px;color:var(--mut);font-size:12.5px}.doc-sheet-cols{display:grid;grid-template-columns:1fr 1fr;gap:0 32px}@media(max-width:580px){.doc-sheet-cols{grid-template-columns:1fr}}.doc-sheet h3{margin:14px 0 4px;font-size:11.5px;font-weight:550;color:var(--mut)}.doc-krow{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:32px;border-bottom:1px solid var(--line);font-size:13px;line-height:20px}.doc-krow:last-child{border-bottom:0}.doc-chips{display:flex;gap:4px;flex:none}.doc-chip{display:inline-flex;align-items:center;justify-content:center;height:22px;min-width:22px;padding:0 6px;border-radius:6px;background:var(--hov);box-shadow:inset 0 -1px 0 var(--edge);font-size:12px}.doc-chip.md{font:11.5px var(--tedix-font-mono,ui-monospace,monospace)}.doc-slash button[aria-selected=true]{background:var(--act)}.doc-menu hr{width:100%;height:0;border:0;border-top:1px solid var(--line);margin:4px 0}.tiptap{outline:0;font-size:16px;line-height:1.62;min-height:50vh;caret-color:var(--pri);overflow-wrap:anywhere}.tiptap>:first-child{margin-top:0}.tiptap p{margin:0 0 .8em}.tiptap h1{font-size:1.875em;line-height:1.22;font-weight:680;letter-spacing:-.024em;margin:1.3em 0 .4em}.tiptap h2{font-size:1.4em;line-height:1.3;font-weight:640;letter-spacing:-.016em;margin:1.3em 0 .35em}.tiptap h3{font-size:1.15em;line-height:1.4;font-weight:620;margin:1.2em 0 .3em}.tiptap .doc-title{font-size:2.3em;font-weight:700}.tiptap [data-hint]:before{content:attr(data-hint);float:left;height:0;pointer-events:none;color:var(--mut);opacity:.65}.tiptap blockquote{margin:0 0 .8em;padding-left:14px;border-left:2px solid var(--edge);color:color-mix(in srgb,var(--fg) 72%,transparent)}.tiptap pre{font:13px/1.55 var(--tedix-font-mono,ui-monospace,monospace);background:var(--hov);margin:0 0 1em;padding:12px 14px;border-radius:8px;white-space:pre-wrap}.tiptap code{font-family:var(--tedix-font-mono,ui-monospace,monospace);font-size:.9em}.tiptap :not(pre)>code{background:var(--act);padding:.1em .3em;border-radius:4px}.tiptap hr{border:0;border-top:1px solid var(--edge);margin:1.6em 0}.tiptap ul,.tiptap ol{margin:0 0 .8em;padding-left:1.5em}.tiptap li p{margin:0 0 .2em}.tiptap ul[data-type=taskList]{list-style:none;padding-left:0}.tiptap li[data-checked]{display:flex;gap:9px}.tiptap li[data-checked]>div{flex:1}.tiptap li[data-checked=true]>div{color:var(--mut)}.tiptap input[type=checkbox]{appearance:none;display:grid;place-content:center;width:16px;height:16px;margin:5px 0 0;border:1.5px solid color-mix(in srgb,var(--fg) 34%,transparent);border-radius:4.5px;cursor:pointer;transition:background .12s}.tiptap input:checked{background:var(--pri);border-color:var(--pri)}.tiptap input:checked:after{content:"";width:8px;height:4px;margin-top:-2px;border:solid var(--tedix-on-primary,HighlightText);border-width:0 0 2px 2px;transform:rotate(-45deg)}.tiptap table{border-collapse:separate;border-spacing:0;table-layout:fixed;width:100%;margin:0 0 1em;border:1px solid var(--edge);border-radius:8px;overflow:hidden}.tiptap th,.tiptap td{border:solid var(--line);border-width:0 1px 1px 0;min-width:60px;padding:7px 10px;position:relative;vertical-align:top;text-align:left}.tiptap :is(th,td):last-child{border-right:0}.tiptap tr:last-child>*{border-bottom:0}.tiptap th{background:color-mix(in srgb,var(--fg) 3.5%,transparent);font-weight:600}.tiptap :is(th,td) p{margin:0}.tiptap .selectedCell:after{content:"";position:absolute;inset:0;background:color-mix(in srgb,var(--pri) 12%,transparent);pointer-events:none}.tiptap .column-resize-handle{position:absolute;right:0;top:0;bottom:0;width:3px;background:var(--pri)}.tiptap img{max-width:100%;height:auto;border-radius:6px}.tiptap .ProseMirror-selectednode{outline:2px solid var(--pri)}.tiptap aside,.tiptap [data-type=details]{margin:0 0 1em;padding:11px 14px;border-radius:8px;background:var(--hov)}.tiptap [data-type=details]{display:flex;gap:6px}.tiptap [data-type=details]>button{flex:none;width:22px;height:26px;border:0;border-radius:5px;background:none;cursor:pointer}.tiptap [data-type=details]>button:before{content:"▸"}.tiptap .is-open>button:before{content:"▾"}.tiptap [data-type=details]>div{flex:1;min-width:0}.tiptap summary{list-style:none;font-weight:600}.tiptap :is(aside,[data-type=detailsContent])>:last-child{margin-bottom:0}.tiptap a{color:var(--pri);text-decoration:underline}@keyframes doc-mark{0%{background:transparent}10%,50%{background:color-mix(in srgb,var(--pri) 17%,transparent)}to{background:transparent}}@keyframes doc-wash{0%{background:transparent}20%{background:color-mix(in srgb,var(--pri) 6.5%,transparent)}to{background:transparent}}@keyframes doc-rise{from{transform:translateY(5px)}}.doc-landed-words{border-radius:3px;animation:doc-mark 1.9s var(--ease) both}.doc-landed{border-radius:7px;animation:doc-wash 1.3s var(--ease) both,doc-rise .28s var(--ease) both}@keyframes doc-tick{0%{opacity:0}15%{opacity:1}to{opacity:0}}@keyframes doc-ghost{0%{opacity:.85;filter:none;max-height:6em}to{opacity:0;filter:blur(1.5px);max-height:0}}.doc-removed{display:inline-block;width:2px;height:1.1em;margin:0 1px;vertical-align:text-bottom;border-radius:1px;background:color-mix(in srgb,var(--pri) 70%,transparent);animation:doc-tick 1.1s var(--ease) both;pointer-events:none}.doc-removed-block{display:block;overflow:hidden;white-space:pre-wrap;color:var(--mut);animation:doc-ghost .22s ease-out both;pointer-events:none}@media(prefers-reduced-motion:reduce){.doc-landed,.doc-landed-words{animation:none;background:color-mix(in srgb,var(--pri) 14%,transparent)}}@media(pointer:coarse){.doc-toolbar button,.doc-toolbar select,.doc-menu button,.doc-link input,.doc-link button{height:44px;min-width:44px}.doc-status{top:62px}}`;

const featureCss = `
[data-doc-workspace-file]{display:grid;place-items:center;height:clamp(180px,40vw,300px);margin:12px 0;border:1px solid var(--line);border-radius:8px;color:var(--mut)}
.doc-page{transition:max-width .32s var(--ease)}
.doc-page[data-typeface=sans] .tiptap{font-family:var(--tedix-font,system-ui,sans-serif);font-size:16px;line-height:1.65}
.doc-page[data-typeface=serif] .tiptap{font-family:ui-serif,Georgia,Cambria,"Times New Roman",serif;font-size:18px;line-height:1.6}
.doc-page[data-typeface=mono] .tiptap{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:14.5px;line-height:1.7}
.doc-page[data-wide=true]{max-width:calc(980px + 2*clamp(20px,5.5vw,52px))}
.doc-toolbar .doc-more{margin-left:0;position:static}.doc-toolbar .doc-appearance-button{margin-left:auto;position:sticky;right:0;background:var(--bg);font-weight:650;letter-spacing:-.04em}
.doc-appearance{position:fixed;width:250px;padding:10px}.doc-appearance-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}.doc-appearance-grid button{height:58px;display:flex;flex-direction:column;align-items:flex-start;justify-content:space-between;padding:9px}.doc-appearance-grid button[aria-pressed=true]{box-shadow:inset 0 0 0 1.5px var(--pri)}.doc-appearance-grid small{font-size:10px;color:var(--mut)}.doc-wide{width:100%;margin-top:8px;display:flex!important;grid-template-columns:1fr auto!important;justify-content:space-between!important;padding:0 9px!important}.doc-wide i{width:28px;height:16px;border-radius:9px;background:var(--edge);position:relative}.doc-wide i:after{content:"";position:absolute;width:12px;height:12px;left:2px;top:2px;border-radius:50%;background:var(--bg);transition:transform .18s var(--ease)}.doc-wide[aria-pressed=true] i{background:var(--pri)}.doc-wide[aria-pressed=true] i:after{transform:translateX(12px)}
.doc-outline{position:fixed;z-index:2;right:14px;top:50%;transform:translateY(-50%);max-height:64vh;padding:8px 0;display:flex;flex-direction:column;align-items:flex-end;overflow:auto;filter:drop-shadow(0 8px 18px transparent);transition:padding .16s var(--ease),background .16s,filter .16s;border-radius:10px}.doc-outline:hover,.doc-outline:focus-within{padding:9px;background:var(--card);filter:drop-shadow(0 8px 18px color-mix(in srgb,var(--fg) 18%,transparent))}.doc-outline button{border:0;background:none;min-height:22px;padding:0;display:flex;align-items:center;justify-content:flex-end;gap:9px;cursor:pointer;color:var(--mut)}.doc-outline i{display:block;height:2px;width:var(--dash);background:currentColor;border-radius:2px;opacity:.46;transition:opacity .14s,transform .14s}.doc-outline button[aria-current=true]{color:var(--pri)}.doc-outline button[aria-current=true] i{opacity:1;transform:scaleY(1.5)}.doc-outline span{display:none;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px;line-height:1.35}.doc-outline:hover span,.doc-outline:focus-within span{display:block}.doc-outline:hover i,.doc-outline:focus-within i{order:2}
.doc-agent-caret{position:fixed;z-index:4;width:2px;min-height:8px;background:var(--pri);opacity:0;pointer-events:none;transition:left .28s var(--ease),top .28s var(--ease),height .28s var(--ease),opacity .35s}.doc-agent-caret.on{opacity:.85;transition:left .28s var(--ease),top .28s var(--ease),height .28s var(--ease),opacity .12s}
`;

export async function mountDocClient(
	root: HTMLElement,
	bridge: DocClientBridge,
) {
	const style = document.createElement("style");
	style.textContent =
		css +
		featureCss +
		EDITOR_SAVE_STATUS_CSS +
		`.tiptap mark:not([data-color]){color:inherit;background-color:${documentColorCss(DEFAULT_HIGHLIGHT, "highlight")}}`;
	document.head.append(style);
	root.innerHTML = `<main aria-label="Doc gadget"><div class="doc-top"><div class="doc-toolbar" role="toolbar" aria-label="Document formatting"></div>${EDITOR_SAVE_STATUS}</div><div class="doc-status" role="status" aria-live="polite"></div><form class="doc-link" hidden><input type="text" aria-label="Link URL" placeholder="Paste or type a link"><button type="submit">Apply</button></form><div class="doc-menu" role="menu" aria-label="More" hidden></div><div class="doc-menu doc-slash" role="listbox" aria-label="Insert" hidden></div><div class="doc-menu doc-block-menu" role="menu" aria-label="Block" hidden></div><div class="doc-gutter" hidden><button type="button" class="doc-add" aria-label="Add below" title="Add a block below · ⌥-click adds one above"><svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg></button><button type="button" class="doc-handle" aria-label="Drag to move, or click for block options" title="Drag to move · Click for options"><svg viewBox="0 0 10 16" width="10" height="16" fill="currentColor"><circle cx="2.5" cy="3.5" r="1.3"/><circle cx="7.5" cy="3.5" r="1.3"/><circle cx="2.5" cy="8" r="1.3"/><circle cx="7.5" cy="8" r="1.3"/><circle cx="2.5" cy="12.5" r="1.3"/><circle cx="7.5" cy="12.5" r="1.3"/></svg></button></div><i class="doc-drop" hidden></i><div class="doc-ghost" hidden></div><div class="doc-menu doc-table-picker" role="dialog" aria-label="Insert table" hidden></div><div class="doc-menu doc-table-menu" role="menu" aria-label="Table" hidden></div><button type="button" class="doc-table-pill col" title="Column" aria-label="Column" hidden>⋯</button><button type="button" class="doc-table-pill row" title="Row" aria-label="Row" hidden>⋮</button><button type="button" class="doc-table-add row" title="Add row" aria-label="Add row" hidden>+</button><button type="button" class="doc-table-add col" title="Add column" aria-label="Add column" hidden>+</button><div class="doc-menu doc-colors" role="dialog" aria-label="Text color and highlight" hidden></div><div class="doc-keys" hidden></div><input type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden><section class="doc-page" aria-label="Document page"><div class="doc-skel"><i></i><i></i><i></i><i></i><i></i></div></section></main>`;
	const main = root.querySelector("main")!;
	const appearanceMenu = document.createElement("div");
	appearanceMenu.className = "doc-menu doc-appearance";
	appearanceMenu.setAttribute("role", "dialog");
	appearanceMenu.setAttribute("aria-label", "Typeface & width");
	appearanceMenu.hidden = true;
	const outline = document.createElement("nav");
	outline.className = "doc-outline";
	outline.setAttribute("aria-label", "Document outline");
	outline.hidden = true;
	const agentCaret = document.createElement("i");
	agentCaret.className = "doc-agent-caret";
	agentCaret.setAttribute("aria-hidden", "true");
	main.append(appearanceMenu, outline, agentCaret);
	const get = <T extends HTMLElement>(selector: string) =>
		root.querySelector<T>(selector)!;
	const saveStatus = get(".editor-save-status"),
		status = get(".doc-status"),
		page = get(".doc-page"),
		toolbar = get(".doc-toolbar"),
		menu = get(".doc-menu"),
		slash = get(".doc-slash"),
		colors = get(".doc-colors"),
		blockMenu = get(".doc-block-menu"),
		handle = get<HTMLButtonElement>(".doc-handle"),
		addButton = get<HTMLButtonElement>(".doc-add"),
		gutter = get(".doc-gutter"),
		ghost = get(".doc-ghost"),
		tablePicker = get(".doc-table-picker"),
		tableMenu = get(".doc-table-menu"),
		tablePills = [
			get<HTMLButtonElement>(".doc-table-pill.col"),
			get<HTMLButtonElement>(".doc-table-pill.row"),
			get<HTMLButtonElement>(".doc-table-add.row"),
			get<HTMLButtonElement>(".doc-table-add.col"),
		],
		drop = get(".doc-drop"),
		shortcuts = get(".doc-keys"),
		linkForm = get<HTMLFormElement>(".doc-link"),
		linkInput = get<HTMLInputElement>(".doc-link input"),
		imageInput = get<HTMLInputElement>("input[type=file]");
	const context = await bridge.call<Context>("context");
	const slot = context.settings?.slot;
	if (!slot || !context.workspaceId)
		throw new Error("Document slot is not configured");
	// Someone invited through a link to edit: their page saves changes but
	// cannot store a new picture or build a Word, PDF, HTML or PNG file.
	const visitor = context.role === "edit";
	const editable =
		(context.role === "owner" ||
			context.role === "build" ||
			context.role === "edit") &&
		!!context.grants?.some(
			(grant) =>
				grant.slot === slot && grant.operations.includes("outputs.write"),
		);
	// `loaded` is the saved copy the draft started from; `draft` carries the
	// parts of the document the editor does not show, such as an attached file.
	let loaded: Saved | undefined,
		draft: DocumentContent | undefined,
		editor: Editor | undefined,
		waiting: Promise<void> | undefined,
		tail: Promise<unknown> = Promise.resolve();
	let basis = 0,
		dirty = false,
		available = false,
		destroyed = false,
		busy = false,
		tries = 0,
		failedWhy = "",
		since = 0,
		frame = 0,
		agentPos = -1;
	let saveTimer: ReturnType<typeof setTimeout> | undefined,
		draftTimer: typeof saveTimer,
		statusTimer: typeof saveTimer,
		landedTimer: typeof saveTimer,
		outlineTimer: typeof saveTimer,
		agentTimer: typeof saveTimer;
	// What someone else changed while the document was open here.
	const landed = createLandedChanges<DocumentContent>({
			documentBlocks: blocksFromRichText,
		}),
		input = watchForInput(window);
	let offering = false;
	const buttons: {
		node: HTMLButtonElement;
		active?: () => boolean;
		can?: () => boolean;
	}[] = [];

	/** Show a short status. Plain notes fade; anything with a choice stays. */
	function say(
		text = "",
		error = false,
		actions: Action[] = [],
		brief = false,
	) {
		clearTimeout(statusTimer);
		mark();
		offering = false;
		status.textContent = text;
		status.dataset.error = String(error);
		for (const [label, run] of actions) {
			const node = document.createElement("button");
			node.type = "button";
			node.textContent = label;
			node.onclick = run;
			status.append(node);
		}
		// A pending choice comes back once a passing note has been read.
		if (text && !actions.length)
			statusTimer = setTimeout(
				() => (landed.undoable ? offerUndo() : say()),
				brief ? 1300 : 7000,
			);
	}
	/** The steady save state: there is no Save button, so this always answers "is it saved?". */
	function mark() {
		showEditorSaveStatus(saveStatus, {
			active: !!loaded && editable && available,
			dirty,
			saving: busy,
			error: failedWhy,
		});
	}
	const reason = (error: unknown, fallback: string) =>
		error instanceof Error && error.message ? error.message : fallback;
	const call = <T>(method: string, input: unknown = {}) =>
		bridge.call<T>("app.call", { method, args: [input] });
	// The host reads the bound Output directly; the app server is the fallback
	// for hosts that cannot (share links, older hosts).
	const read = () =>
		bridge
			.call<Saved>("outputs.readRevision", { slot })
			.catch(() => call<Saved>("readDocument"));
	// Saves send only what changed and catching up fetches only what changed.
	const outputSync = createOutputSync<DocumentContent, Saved>(bridge, slot, {
		documentBlocks: blocksFromRichText,
	});
	const draftArgs = () => ({ slot, outputId: loaded!.output.id });
	const clearDraft = () => {
		clearTimeout(draftTimer);
		if (loaded && editable)
			void bridge.call("app.draft.clear", draftArgs()).catch(() => undefined);
	};
	/** One save or refresh at a time, in the order they were asked for. */
	const queue = <T>(work: () => Promise<T>): Promise<T> => {
		const next = tail.then(work, work);
		tail = next.catch(() => undefined);
		return next;
	};
	function parse(value: Saved): Saved {
		if (
			value?.output?.workspaceId !== context.workspaceId ||
			value.output.kind !== "document" ||
			!value.output.id ||
			!Number.isInteger(value.revision?.revision) ||
			value.revision.content?.kind !== "document" ||
			!Array.isArray(value.revision.content.blocks) ||
			(loaded && loaded.output.id !== value.output.id)
		)
			throw new Error("The app returned an invalid document");
		return value;
	}

	// Toolbar state is read at most once per frame, however fast someone types.
	function paint() {
		frame = 0;
		if (destroyed) return;
		const on = !!editor && editable && available;
		if (editor && editor.isEditable !== on) editor.setEditable(on, false);
		for (const { node, active, can } of buttons) {
			const off = !on || (can ? !can() : false);
			if (node.disabled !== off) node.disabled = off;
			if (active) {
				const pressed = String(on && active());
				if (node.getAttribute("aria-pressed") !== pressed)
					node.setAttribute("aria-pressed", pressed);
			}
		}
		if (blockStyle) {
			blockStyle.disabled = !on;
			if (on) blockStyle.value = currentDocumentStyle(editor!);
		}
		if (paintButton && editor) {
			const text = editor.getAttributes("textStyle").color as
				| string
				| undefined;
			const highlight = editor.getAttributes("highlight").color as
				| string
				| undefined;
			paintButton.style.setProperty(
				"--paint-text",
				documentColorCss(text, "text") ?? "transparent",
			);
			paintButton.style.setProperty(
				"--paint-fill",
				documentColorCss(highlight, "highlight") ?? "transparent",
			);
		}
	}
	const controls = () => {
		frame ||= requestAnimationFrame(paint);
	};
	const appearance = () => ({
		typeface: draft?.appearance?.typeface ?? ("sans" as const),
		wide: draft?.appearance?.wide ?? false,
	});
	const sameAppearance = (a?: DocumentContent, b?: DocumentContent) =>
		(a?.appearance?.typeface ?? "sans") ===
			(b?.appearance?.typeface ?? "sans") &&
		(a?.appearance?.wide ?? false) === (b?.appearance?.wide ?? false) &&
		JSON.stringify(a?.appearance?.footer ?? null) ===
			JSON.stringify(b?.appearance?.footer ?? null);
	function showAppearance() {
		const value = appearance();
		page.dataset.typeface = value.typeface;
		page.dataset.wide = String(value.wide);
		for (const node of appearanceMenu.querySelectorAll<HTMLButtonElement>(
			"[data-typeface]",
		))
			node.setAttribute(
				"aria-pressed",
				String(node.dataset.typeface === value.typeface),
			);
		appearanceMenu
			.querySelector<HTMLButtonElement>(".doc-wide")
			?.setAttribute("aria-pressed", String(value.wide));
	}
	function updateOutlineCurrent() {
		if (outline.hidden) return;
		const threshold = toolbar.getBoundingClientRect().bottom + 40;
		let current = -1;
		for (const [index, node] of [
			...outline.querySelectorAll<HTMLButtonElement>("button"),
		].entries()) {
			const dom = editor?.view.nodeDOM(Number(node.dataset.pos));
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
					const dom = editor?.view.nodeDOM(heading.pos);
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
	function moveAgentCaret(pos: number) {
		if (!editor) return;
		agentPos = pos;
		try {
			const box = editor.view.coordsAtPos(pos);
			agentCaret.style.left = `${box.left}px`;
			agentCaret.style.top = `${box.top}px`;
			agentCaret.style.height = `${Math.max(8, box.bottom - box.top)}px`;
			agentCaret.classList.add("on");
			clearTimeout(agentTimer);
			agentTimer = setTimeout(() => agentCaret.classList.remove("on"), 1400);
		} catch {
			agentCaret.classList.remove("on");
		}
	}

	/** The document as it is on screen, in the shape a save sends. */
	function snapshot(): DocumentContent {
		const richText = editor!.getJSON() as OsRichTextDocument;
		return { ...draft!, richText, blocks: blocksFromRichText(richText) };
	}
	/** Check that this editor can show and keep everything in a document. */
	function check(content: DocumentContent): DocNode {
		const source = migrateDocumentColors(content.richText);
		const { nodes, marks } = editor!.schema;
		const known = (
			part: { type: string; attrs?: Record<string, unknown> },
			types: Record<string, { spec: { attrs?: object } }>,
		) => {
			const type = types[part.type];
			if (
				!type ||
				Object.keys(part.attrs ?? {}).some(
					(key) => !(key in (type.spec.attrs ?? {})),
				)
			)
				throw new Error(
					"This document uses formatting this editor cannot preserve. Its saved content has not changed.",
				);
		};
		const validate = (list: OsRichTextNode[]) => {
			for (const node of list) {
				known(node, nodes);
				for (const mark of node.marks ?? []) known(mark, marks);
				if (node.content) validate(node.content);
			}
		};
		validate(source.content);
		const node = editor!.schema.nodeFromJSON(
			source.content.length
				? source
				: { type: "doc" as const, content: [{ type: "paragraph" }] },
		);
		node.check();
		return node;
	}
	/**
	 * Put a document on screen by changing only the part that differs, as one
	 * step that undo skips. The caret, the selection and the text in view stay
	 * where they are. With `edit` it is the person's own change instead.
	 */
	function show(next: DocNode, edit = false) {
		const { state, view } = editor!,
			before = state.doc.content;
		const start = before.findDiffStart(next.content);
		if (start === null) return;
		let { a, b } = before.findDiffEnd(next.content)!;
		const overlap = start - Math.min(a, b);
		if (overlap > 0) {
			a += overlap;
			b += overlap;
		}
		// An edit the person asked for is theirs: it saves and can be undone.
		const quiet = <T extends { setMeta(key: string, value: unknown): T }>(
			step: T,
		) =>
			edit
				? step
				: step.setMeta("addToHistory", false).setMeta("preventUpdate", true);
		let anchor = state.selection.head,
			top: number | undefined;
		try {
			const box = page.getBoundingClientRect();
			anchor =
				view.posAtCoords({ left: box.left + box.width / 2, top: 80 })?.pos ??
				anchor;
			// Text that is itself being replaced cannot hold the view in place.
			if (anchor < start || anchor > a) top = view.coordsAtPos(anchor).top;
		} catch {
			// Nothing is laid out yet, so there is no position to keep.
		}
		try {
			const step = quiet(state.tr.replace(start, a, next.slice(start, b)));
			anchor = step.mapping.map(anchor);
			view.dispatch(step);
		} catch {
			quiet(
				editor!.chain().setContent(next.toJSON(), { emitUpdate: false }),
			).run();
			top = undefined;
		}
		try {
			if (top !== undefined) scrollBy(0, view.coordsAtPos(anchor).top - top);
		} catch {
			// As above.
		}
		controls();
	}

	function retain() {
		clearTimeout(draftTimer);
		if (!loaded || !editor || !dirty || !editable || destroyed) return;
		// The plain-block copy is rebuilt on save; a kept draft only needs the text.
		void bridge
			.call("app.draft.write", {
				...draftArgs(),
				revision: basis,
				content: {
					...draft!,
					richText: editor.getJSON() as OsRichTextDocument,
				},
			})
			.catch(() => undefined);
	}
	function schedule() {
		clearTimeout(saveTimer);
		if (destroyed) return;
		saveTimer = setTimeout(
			() => void save(false),
			Math.max(0, Math.min(SAVE_IDLE_MS, since + SAVE_MAX_MS - Date.now())),
		);
	}
	function changed() {
		if (!loaded || !available) return;
		landed.clear();
		if (offering) say();
		if (!dirty) since = Date.now();
		dirty = true;
		mark();
		schedule();
		clearTimeout(draftTimer);
		draftTimer = setTimeout(retain, 1000);
		scheduleOutline();
	}
	/**
	 * Show what someone else's save changed on screen: each part lights up
	 * where it is, one after another, and the first comes into view when the
	 * person is only watching. An agent's change can be taken back.
	 */
	function land(before: DocNode, after: DocNode, agent: boolean) {
		const ranges = landedRanges(before, after);
		const content = (doc: DocNode): DocumentContent => ({
			...draft!,
			richText: doc.toJSON() as OsRichTextDocument,
		});
		if (!before.eq(after)) landed.add(content(before), content(after), agent);
		if (!ranges.length) return;
		showLanded(editor!, ranges);
		if (agent) moveAgentCaret(ranges[ranges.length - 1]!.to);
		clearTimeout(landedTimer);
		landedTimer = setTimeout(
			() => editor && !destroyed && showLanded(editor, []),
			LANDED_SHOWN_MS + landedDelay(ranges.length - 1, ranges.length),
		);
		if (input.watching && !dirty)
			try {
				const box = editor!.view.coordsAtPos(ranges[0]!.from);
				if (box.top < 56 || box.bottom > innerHeight - 24)
					scrollTo({
						top: scrollY + box.top - innerHeight / 3,
						behavior: matchMedia("(prefers-reduced-motion:reduce)").matches
							? "auto"
							: "smooth",
					});
			} catch {
				// Nothing is laid out yet, so there is nowhere to scroll to.
			}
		if (agent && editable) offerUndo();
	}
	function offerUndo() {
		say("An agent changed this document.", false, [
			["Undo agent change", undoLanded],
		]);
		offering = true;
		statusTimer = setTimeout(() => offering && say(), LANDED_UNDO_MS);
	}
	/**
	 * Take the agent's change set back out as an edit of the person's own: it
	 * saves as a new change and their own undo brings the agent's work back.
	 */
	function undoLanded() {
		if (!editor?.isEditable || !landed.undoable) return say();
		const before = editor.state.doc,
			content = landed.undo(snapshot());
		if (!content) return say();
		const next = check(content);
		show(next, true);
		if (!before.eq(editor.state.doc)) changed();
		showLanded(editor, landedRanges(before, next));
		clearTimeout(landedTimer);
		landedTimer = setTimeout(
			() => editor && !destroyed && showLanded(editor, []),
			LANDED_SHOWN_MS,
		);
		say("Agent change undone.", false, [], true);
	}
	/** A document as this editor writes it, so comparisons see real changes only. */
	function normalized(value: DocumentContent): DocumentContent {
		return { ...value, richText: check(value).toJSON() as OsRichTextDocument };
	}
	/**
	 * Bring a newer saved copy into the editor. Changes to different parts
	 * are both kept, down to different words of one paragraph; a choice is
	 * asked for only where the same words changed.
	 * A draft restored from an older copy is compared with that copy
	 * (`older`); only when it is no longer stored is the draft kept or
	 * replaced as a whole.
	 */
	function absorb(
		latest: Saved,
		prefer?: OutputMergePreference,
		older?: DocumentContent,
	) {
		const saved = latest.revision.content;
		let content = saved;
		if (dirty) {
			const mine = snapshot();
			const base =
				basis === loaded!.revision.revision ? loaded!.revision.content : older;
			const merge = (side: OutputMergePreference | undefined) =>
				mergeOutputContent(normalized(base!), mine, normalized(saved), {
					prefer: side,
					documentBlocks: blocksFromRichText,
				});
			// Where both changed the same words, the person's words stay, without
			// a question; with nothing older to compare against, their whole
			// unsaved version stays.
			const result = !base
				? { ok: true as const, content: prefer === "theirs" ? saved : mine }
				: merge(prefer ?? "mine");
			if (!result.ok) {
				content = mine;
			} else content = result.content as DocumentContent;
		}
		const next = check(content);
		dirty &&= !next.eq(check(saved)) || !sameAppearance(content, saved);
		const before = editor!.state.doc;
		loaded = latest;
		basis = latest.revision.revision;
		draft = content;
		show(next);
		showAppearance();
		scheduleOutline();
		land(before, editor!.state.doc, savedByAgent(latest.revision));
		if (dirty) {
			since = Date.now();
			schedule();
			retain();
		} else {
			clearTimeout(saveTimer);
			clearDraft();
		}
		mark();
	}
	/** Stop showing a document this person may no longer read. */
	function close(error: unknown) {
		available = false;
		page.hidden = true;
		editor?.setEditable(false, false);
		clearTimeout(saveTimer);
		say(reason(error, "Document access is unavailable"), true, [
			["Try again", () => void queue(load)],
		]);
		clearDraft();
		controls();
	}
	/** The saved copy at `revision`, or undefined when it is no longer stored. */
	async function olderCopy(
		revision: number,
	): Promise<DocumentContent | undefined> {
		try {
			const value = await bridge.call<Saved>("outputs.readRevision", {
				slot,
				revision,
			});
			return value?.revision?.revision === revision &&
				value.revision.content?.kind === "document"
				? value.revision.content
				: undefined;
		} catch {
			return undefined;
		}
	}
	/** Fetch the latest saved copy in the background and fold it in. */
	async function refresh(prefer?: OutputMergePreference): Promise<boolean> {
		if (!loaded || !editor || !available || destroyed || !navigator.onLine)
			return false;
		try {
			const latest = parse(await outputSync.latest(read));
			if (destroyed) return false;
			// A draft restored from an older copy still has to be settled.
			if (
				latest.revision.revision <= loaded.revision.revision &&
				(!dirty || basis === loaded.revision.revision)
			)
				return false;
			const older =
				dirty && basis !== loaded.revision.revision
					? await olderCopy(basis)
					: undefined;
			if (destroyed) return false;
			absorb(latest, prefer, older);
		} catch (error) {
			if (dirty) throw error;
			close(error);
		}
		return true;
	}
	const sync = (prefer?: OutputMergePreference) =>
		queue(() => refresh(prefer)).catch((error) =>
			say(
				`${reason(error, "The newer version could not be loaded")}. Your changes are kept here.`,
				true,
			),
		);
	async function load() {
		try {
			// Opening reads the whole document once; after that, changes only.
			outputSync.forget();
			const value = outputSync.remember(parse(await read()));
			if (destroyed) return;
			loaded = value;
			const savedContent = value.revision.content;
			if (savedContent.file && savedContent.blocks.length === 0) {
				// The host renders the attached file outside the editor frame.
				editor?.destroy();
				editor = undefined;
				toolbar.hidden = true;
				page.hidden = true;
				available = false;
				dirty = false;
				say();
				return;
			}
			toolbar.hidden = false;
			const retained = editable
				? await bridge.call<Draft | null>("app.draft.read", draftArgs())
				: null;
			if (destroyed) return;
			if (
				retained &&
				(retained.content.kind !== "document" ||
					!Number.isInteger(retained.revision) ||
					retained.revision < 1)
			)
				throw new Error("The retained draft is invalid");
			if (!editor) {
				editor = createDocEngine({
					element: page,
					editable,
					onUpdate: changed,
					readImage: async (url) =>
						(
							await bridge.call<{ dataUrl: string }>("outputs.image", {
								slot,
								url,
							})
						).dataUrl,
				});
				editor.registerPlugin(blockSelectionPlugin());
				editor.on("transaction", () => {
					controls();
					slashSync();
				});
			}
			const content = structuredClone(
				retained?.content ?? value.revision.content,
			);
			show(check(content));
			basis = retained?.revision ?? value.revision.revision;
			draft = content;
			showAppearance();
			dirty = !!retained;
			failedWhy = "";
			available = true;
			page.hidden = false;
			scheduleOutline();
			say(dirty ? "Restored your unsaved changes" : "", false, [], true);
			if (dirty) {
				since = Date.now();
				schedule();
			}
		} catch (error) {
			close(error);
		} finally {
			get(".doc-skel")?.remove();
			paint();
		}
	}
	async function write(asked: boolean, again = true): Promise<void> {
		clearTimeout(saveTimer);
		if (!loaded || !editor || !dirty || !editable || !available || destroyed)
			return;
		const sent = editor.state.doc,
			sentDraft = draft,
			content = snapshot();
		busy = true;
		mark();
		try {
			const value = parse(await outputSync.save(content, basis, read, asked));
			if (destroyed) return;
			// Typing carried on while this was saving: the screen is not touched,
			// only the copy that later saves and merges compare against.
			const same =
				check(value.revision.content).eq(sent) &&
				sameAppearance(value.revision.content, content);
			const draftChanged = draft !== sentDraft;
			basis = value.revision.revision;
			if (!draftChanged) draft = content;
			loaded = same
				? value
				: { ...value, revision: { revision: basis, content } };
			dirty = editor.state.doc !== sent || draftChanged;
			// The saved copy also holds someone else's changes: show them.
			if (!same) absorb(value);
			else if (dirty) {
				since = Date.now();
				schedule();
			} else clearDraft();
			// An offer to undo an agent's change stays up through a quiet save.
			if (!offering) say();
			failedWhy = "";
			tries = 0;
			// A link typed just now can only be fetched once it is saved.
			retryLinkedImages();
		} catch (error) {
			if (destroyed) return;
			since = Date.now();
			// A save refused because someone else saved first: bring theirs in.
			if (await refresh().catch(() => false)) {
				if (again && dirty) await write(asked, false);
				return;
			}
			// A refusal that would repeat has no "Try again"; the next change does.
			const lasting = lastingSaveFailure(error);
			// A passing failure is tried again quietly before anyone is told.
			if (!lasting) {
				saveTimer = setTimeout(
					() => void save(false),
					Math.min(SAVE_RETRY_MAX_MS, SAVE_RETRY_MS * 2 ** tries),
				);
				if (tries++ < SAVE_QUIET_RETRIES && !asked) return;
			}
			failedWhy = lasting || reason(error, "Saving failed");
			say(
				lasting ||
					`${reason(error, "Saving failed")}. Your changes are kept here.`,
				true,
				lasting ? [] : [["Try again", () => void save()]],
			);
		} finally {
			busy = false;
			mark();
		}
	}
	/** Save now. Edits made while a save is running are saved right after it. */
	function save(asked = true): Promise<void> {
		return (waiting ??= queue(() => {
			waiting = undefined;
			return write(asked);
		}));
	}

	const mac = /Mac|iP(hone|ad)/.test(navigator.platform);
	const run = () => editor!.chain().focus();

	let openPop: DocPopover | undefined;
	const isPopOpen: DocPopovers["isPopOpen"] = (pop) => openPop?.pop === pop;
	const closePop: DocPopovers["closePop"] = (pop, restoreFocus = false) => {
		if (openPop?.pop !== pop) return;
		const { onClose } = openPop;
		openPop = undefined;
		pop.hidden = true;
		onClose?.(restoreFocus);
	};
	const showPop: DocPopovers["showPop"] = (popover, position) => {
		const { pop } = popover;
		if (openPop && openPop.pop !== pop) closePop(openPop.pop);
		openPop = popover;
		pop.hidden = false;
		if (!position) return;
		const left = position.left - (position.alignRight ? pop.offsetWidth : 0);
		pop.style.left = `${Math.max(8, Math.min(left, innerWidth - pop.offsetWidth - 8))}px`;
		pop.style.top = `${Math.max(8, Math.min(position.top, innerHeight - pop.offsetHeight - 8))}px`;
	};
	const popovers = { showPop, closePop, isPopOpen };
	const focusEditorOnClose = (restoreFocus: boolean) => {
		if (restoreFocus) editor?.commands.focus();
	};
	function openLink(owner?: HTMLElement) {
		if (!editor?.isEditable) return;
		linkInput.value = String(editor.getAttributes("link").href ?? "");
		let left = 16,
			top = 52;
		try {
			const box = editor.view.coordsAtPos(editor.state.selection.from);
			left = box.left;
			top = box.bottom + 8;
		} catch {
			// No layout to measure: open under the toolbar.
		}
		showPop(
			{ pop: linkForm, owner, kind: "dialog", onClose: focusEditorOnClose },
			{ left, top },
		);
		linkInput.select();
	}
	async function addImage(file: File) {
		if (!editor?.isEditable) return;
		try {
			if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) throw 0;
			// Large pictures are scaled down so they stay quick to load.
			let src = await fileToStoredImage(file);
			// The picture is stored with the file; the document names it.
			src = (
				await bridge.call<{ reference: string }>("outputs.uploadImage", {
					slot,
					dataUrl: src,
				})
			).reference;
			if (!destroyed && editor.isEditable)
				run().setImage({ src, alt: file.name }).run();
		} catch (error) {
			say(reason(error, "Use a PNG, JPEG, GIF or WebP image."), true);
		}
	}
	async function chooseWorkspaceFile() {
		if (!editor?.isEditable) return;
		try {
			const resourceId = await bridge.call<string | null>(
				"doc.pickWorkspaceFile",
			);
			if (!resourceId || destroyed || !editor.isEditable) return;
			run()
				.insertContent({
					type: "workspaceFile",
					attrs: { workspaceId: context.workspaceId, resourceId },
				})
				.run();
		} catch {
			say("Workspace files could not be opened.", true);
		}
	}
	const addList = (name: "bulletList" | "orderedList" | "taskList") =>
		run()
			.toggleList(name, name === "taskList" ? "taskItem" : "listItem")
			.run();

	const { slashSync, handleSlashKey } = createDocSlashMenu({
		get editor() {
			return editor;
		},
		run,
		popovers,
		addList,
		slash,
		visitor,
		imageInput,
		chooseWorkspaceFile,
	});
	const docExport = createDocExport({
		bridge,
		slot,
		visitor,
		save,
		say,
		reason,
		get editor() {
			return editor;
		},
		get loaded() {
			return loaded;
		},
		get available() {
			return available;
		},
		get destroyed() {
			return destroyed;
		},
		get dirty() {
			return dirty;
		},
	});
	const { blockStyle, paintButton, showShortcuts } = mountDocToolbar({
		get editor() {
			return editor;
		},
		run,
		popovers,
		focusEditorOnClose,
		addList,
		toolbar,
		menu,
		colors,
		shortcuts,
		imageInput,
		editable,
		visitor,
		mac,
		controls,
		buttons,
		openLink,
		openTablePicker: (anchor) => openTablePicker(anchor),
		docExport,
	});
	const appearanceButton = document.createElement("button");
	appearanceButton.type = "button";
	appearanceButton.className = "doc-appearance-button";
	appearanceButton.textContent = "Aa";
	appearanceButton.title = "Typeface & width";
	appearanceButton.setAttribute("aria-label", "Typeface & width");
	appearanceButton.setAttribute("aria-haspopup", "dialog");
	appearanceButton.onmousedown = (event) => event.preventDefault();
	appearanceButton.onclick = () => {
		if (isPopOpen(appearanceMenu)) return closePop(appearanceMenu);
		showAppearance();
		const box = appearanceButton.getBoundingClientRect();
		showPop(
			{
				pop: appearanceMenu,
				owner: appearanceButton,
				kind: "dialog",
				onClose: focusEditorOnClose,
			},
			{ left: box.right - 250, top: box.bottom + 4 },
		);
	};
	toolbar.append(appearanceButton);
	const appearanceGrid = document.createElement("div");
	appearanceGrid.className = "doc-appearance-grid";
	const setAppearance = (
		typeface: "sans" | "serif" | "mono",
		wide: boolean,
	) => {
		if (!draft || !editable) return;
		const { appearance: old, ...rest } = draft;
		// The page footer has no control here; a typeface change must keep it.
		const footer = old?.footer ? { footer: old.footer } : {};
		draft =
			typeface === "sans" && !wide && !old?.footer
				? rest
				: { ...rest, appearance: { typeface, wide, ...footer } };
		showAppearance();
		changed();
	};
	for (const [typeface, label, sample] of [
		["sans", "Default", "Sans"],
		["serif", "Serif", "Aa"],
		["mono", "Mono", "Aa"],
	] as const) {
		const tile = document.createElement("button");
		tile.type = "button";
		tile.dataset.typeface = typeface;
		tile.disabled = !editable;
		tile.innerHTML = "<span></span><small></small>";
		tile.children[0]!.textContent = label;
		tile.children[1]!.textContent = sample;
		tile.onclick = () => setAppearance(typeface, appearance().wide);
		appearanceGrid.append(tile);
	}
	const wideButton = document.createElement("button");
	wideButton.type = "button";
	wideButton.className = "doc-wide";
	wideButton.disabled = !editable;
	wideButton.innerHTML = "<span>Full width</span><i aria-hidden=true></i>";
	wideButton.onclick = () => {
		const value = appearance();
		setAppearance(value.typeface, !value.wide);
	};
	appearanceMenu.append(appearanceGrid, wideButton);
	menu.onclick = () => closePop(menu);
	menu.onkeydown = (event) => {
		const items = [...menu.querySelectorAll("button")],
			step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
		if (!step) return;
		event.preventDefault();
		items[
			(items.indexOf(document.activeElement as HTMLButtonElement) +
				step +
				items.length) %
				items.length
		]!.focus();
	};

	linkForm.onsubmit = (event) => {
		event.preventDefault();
		if (!editor?.isEditable) return;
		let href = linkInput.value.trim();
		const chain = run().extendMarkRange("link");
		if (!href) chain.unsetLink().run();
		else {
			if (!/^(https?:|mailto:)/i.test(href))
				href = (/^[^/\s]+@[^/\s]+$/.test(href) ? "mailto:" : "https://") + href;
			if (editor.state.selection.empty && !editor.isActive("link"))
				chain.insertContent({
					type: "text",
					text: href,
					marks: [{ type: "link", attrs: { href } }],
				});
			else chain.setLink({ href });
			chain.run();
		}
		closePop(linkForm);
	};
	// Pressing Apply must not take focus from the field and close the card.
	get(".doc-link button").onmousedown = (event) => event.preventDefault();
	linkForm.addEventListener("focusout", (event) => {
		if (!linkForm.contains(event.relatedTarget as Node | null))
			closePop(linkForm);
	});
	imageInput.onchange = () => {
		const file = imageInput.files?.[0];
		imageInput.value = "";
		if (file) void addImage(file);
	};
	const dropped = (event: ClipboardEvent | DragEvent) => {
		const data =
			"clipboardData" in event ? event.clipboardData : event.dataTransfer;
		const file = [...(data?.files ?? [])].find((item) =>
			item.type.startsWith("image/"),
		);
		if (!file || !editor?.isEditable) return;
		event.preventDefault();
		event.stopPropagation();
		if ("clientX" in event) {
			const at = editor.view.posAtCoords({
				left: event.clientX,
				top: event.clientY,
			});
			if (at) editor.commands.setTextSelection(at.pos);
		}
		void addImage(file);
	};
	page.addEventListener("paste", dropped, true);
	page.addEventListener("drop", dropped, true);

	const beforeUnload = (event: BeforeUnloadEvent) => {
		if (dirty) {
			event.preventDefault();
			event.returnValue = "";
		}
	};

	const { openTablePicker } = createDocTables({
		get editor() {
			return editor;
		},
		run,
		popovers,
		page,
		tablePicker,
		tableMenu,
		tablePills,
		isDragging: () => isDragging(),
	});
	const { isDragging } = mountDocBlockHandles({
		get editor() {
			return editor;
		},
		popovers,
		addList,
		page,
		blockMenu,
		handle,
		addButton,
		gutter,
		ghost,
		drop,
		mac,
	});
	const keydown = (event: KeyboardEvent) => {
		const key = event.key.toLowerCase(),
			mod = event.metaKey || event.ctrlKey;
		const target = event.target as Node;
		if (!root.contains(target) && !(key === "escape" && openPop)) return;
		// Whole blocks: Esc selects them, then arrows, Backspace, Cmd+D and Enter.
		if (
			editor?.isEditable &&
			!openPop &&
			editor.view.dom.contains(target) &&
			blockSelectionKey(editor, event)
		) {
			event.preventDefault();
			event.stopPropagation();
			return;
		}
		if (
			openPop?.kind === "slash" &&
			/^(arrow(up|down)|enter|tab|escape)$/.test(key)
		) {
			if (!handleSlashKey(key)) return;
		} else if (mod && key === "z" && !event.shiftKey && offering) {
			// The agent's change is the newest one: undo takes that back first.
			undoLanded();
			event.stopPropagation();
		} else if (key === "escape") {
			if (!openPop) return;
			closePop(openPop.pop, true);
		} else if (mod && key === "s") void save();
		else if (mod && key === "/") {
			event.preventDefault();
			event.stopPropagation();
			if (isPopOpen(shortcuts)) closePop(shortcuts);
			else showShortcuts();
		} else if (mod && key === "k") openLink();
		else if (editor?.isEditable && mod && event.shiftKey && key === "x")
			run().toggleStrike().run();
		else if (editor?.isEditable && mod && event.shiftKey && key === "h")
			editor.isActive("highlight")
				? run().unsetHighlight().run()
				: run().setHighlight({ color: DEFAULT_HIGHLIGHT }).run();
		else if (editor?.isEditable && mod && key === "\\")
			run().unsetAllMarks().run();
		else if (
			editor?.isEditable &&
			mod &&
			event.altKey &&
			/^Digit[0-3]$/.test(event.code)
		)
			applyDocumentStyle(
				editor,
				event.code === "Digit0"
					? "paragraph"
					: (event.code.slice(5) as "1" | "2" | "3"),
			);
		else if (
			editor?.isEditable &&
			mod &&
			key === "enter" &&
			editor.isActive("taskItem")
		)
			run()
				.updateAttributes("taskItem", {
					checked: !editor.getAttributes("taskItem").checked,
				})
				.run();
		else if (mod && key === "d" && editor?.isEditable && !event.shiftKey)
			duplicateDocumentBlock(editor, editor.state.selection.$from.index(0));
		else if (
			editor &&
			event.altKey &&
			event.shiftKey &&
			(key === "arrowup" || key === "arrowdown")
		)
			moveDocumentBlock(editor, key === "arrowup" ? -1 : 1);
		else return;
		event.preventDefault();
		// Handled here: the editor's own binding for the same keys must not run too.
		event.stopPropagation();
	};
	const pointerdown = (event: Event) => {
		if (!openPop) return;
		const { pop, owner, content = pop } = openPop;
		const target = event.target as Node;
		if (content.contains(target) || owner?.contains(target)) return;
		// The shortcuts backdrop is outside its card, but restores editor focus.
		closePop(pop, pop.contains(target));
	};
	const flush = (event: Event) => {
		if (
			dirty &&
			(event.type === "pagehide" || document.visibilityState === "hidden")
		) {
			retain();
			void save(false);
		}
	};
	// Only slot geometry and references leave the editor. The host owns the viewer
	// and reads the media through the signed workspace-file endpoint.
	let fileFrame = 0;
	let lastFileLayout = "";
	let nextSlot = 0;
	const fileSlots = new WeakMap<HTMLElement, number>();
	function reportFileSlots() {
		if (visitor || destroyed || fileFrame) return;
		fileFrame = requestAnimationFrame(() => {
			fileFrame = 0;
			const top = Math.max(0, toolbar.getBoundingClientRect().bottom);
			const slots = [];
			for (const node of page.querySelectorAll<HTMLElement>(
				"[data-doc-workspace-file]",
			)) {
				if (
					node.dataset.workspaceId !== context.workspaceId ||
					!node.dataset.resourceId
				)
					continue;
				const rect = node.getBoundingClientRect();
				if (
					rect.width <= 0 ||
					rect.height <= 0 ||
					rect.bottom <= top ||
					rect.top >= innerHeight
				)
					continue;
				if (!fileSlots.has(node)) fileSlots.set(node, ++nextSlot);
				slots.push({
					id: fileSlots.get(node),
					resourceId: node.dataset.resourceId,
					x: Math.round(rect.x),
					y: Math.round(rect.y),
					width: Math.round(rect.width),
					height: Math.round(rect.height),
				});
				if (slots.length === 24) break;
			}
			if (!slots.length && !lastFileLayout) return;
			const layout = {
				slots,
				top: Math.round(top),
				hidden: !!root.querySelector(
					".doc-menu:not([hidden]), .doc-link:not([hidden])",
				),
			};
			const serialized = JSON.stringify(layout);
			if (serialized === lastFileLayout) return;
			lastFileLayout = slots.length ? serialized : "";
			void bridge.call("doc.fileSlots", layout).catch(() => undefined);
		});
	}
	const fileMutations = visitor ? null : new MutationObserver(reportFileSlots);
	fileMutations?.observe(root, {
		subtree: true,
		childList: true,
		attributes: true,
		attributeFilter: ["hidden", "data-resource-id"],
	});
	const fileResize =
		!visitor && typeof ResizeObserver !== "undefined"
			? new ResizeObserver(reportFileSlots)
			: null;
	fileResize?.observe(page);
	const onScroll = () => {
		reportFileSlots();
		toolbar.parentElement!.toggleAttribute("data-scrolled", scrollY > 2);
		updateOutlineCurrent();
		if (agentPos >= 0 && agentCaret.classList.contains("on"))
			moveAgentCaret(agentPos);
	};
	const onResize = () => {
		scheduleOutline();
		reportFileSlots();
	};
	const onMessage = (event: MessageEvent) => {
		if (
			event.source !== window.parent ||
			event.data?.jsonrpc !== "2.0" ||
			event.data.method !== "tedix/outputs-changed" ||
			!Array.isArray(event.data.params?.outputs) ||
			!loaded
		)
			return;
		for (const output of event.data.params.outputs)
			if (
				output.slot === slot &&
				output.outputId === loaded.output.id &&
				Number.isInteger(output.revision) &&
				output.revision > loaded.revision.revision
			)
				return void sync();
	};
	const onOnline = () => {
		mark();
		if (dirty && !busy) void save(false);
	};
	window.addEventListener("message", onMessage);
	window.addEventListener("online", onOnline);
	window.addEventListener("offline", mark);
	window.addEventListener("beforeunload", beforeUnload);
	window.addEventListener("pagehide", flush);
	window.addEventListener("scroll", onScroll, { passive: true });
	window.addEventListener("resize", onResize, { passive: true });
	document.addEventListener("visibilitychange", flush);
	document.addEventListener("pointerdown", pointerdown, true);
	document.addEventListener("keydown", keydown, true);
	paint();
	await queue(load);
	return {
		get editor() {
			return editor;
		},
		get dirty() {
			return dirty;
		},
		save,
		destroy() {
			destroyed = true;
			if (openPop) closePop(openPop.pop);
			for (const timer of [
				saveTimer,
				draftTimer,
				statusTimer,
				landedTimer,
				outlineTimer,
				agentTimer,
			])
				clearTimeout(timer);
			input.stop();
			cancelAnimationFrame(frame);
			cancelAnimationFrame(fileFrame);
			fileMutations?.disconnect();
			fileResize?.disconnect();
			editor?.destroy();
			style.remove();
			window.removeEventListener("message", onMessage);
			window.removeEventListener("online", onOnline);
			window.removeEventListener("offline", mark);
			window.removeEventListener("beforeunload", beforeUnload);
			window.removeEventListener("pagehide", flush);
			window.removeEventListener("scroll", onScroll);
			window.removeEventListener("resize", onResize);
			document.removeEventListener("visibilitychange", flush);
			document.removeEventListener("pointerdown", pointerdown, true);
			document.removeEventListener("keydown", keydown, true);
		},
	};
}
