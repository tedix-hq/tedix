import { documentColorCss } from "@tedix/api-contract/utils/os-document-colors";
import { germanCopy, isGermanOsLocale } from "@/shared/os-copy-de";
import { editorChrome } from "./editor-locale";
import {
	EDITOR_SAVE_STATUS,
	EDITOR_SAVE_STATUS_CSS,
} from "./editor-save-status";

import { OFFICE_FIGURE_CSS } from "./office-figure-style";

export const DEFAULT_HIGHLIGHT = "palette:yellow";
/**
 * A toolbar on a screen this narrow shows the list, to-do, bold and table
 * buttons first, and keeps only Comments and More in view beside them.
 */
export const PHONE_WIDTH = 480;
const css = `:root{--ease:cubic-bezier(.2,.8,.2,1);--fg:var(--tedix-fg,CanvasText);--danger:var(--tedix-danger,light-dark(#c0262d,#ffacaa));--bg:var(--tedix-bg,Canvas);--pri:var(--tedix-primary,Highlight);--mut:var(--tedix-muted-fg,GrayText);--hov:color-mix(in srgb,var(--fg) 5.5%,var(--bg));--act:color-mix(in srgb,var(--fg) 8.5%,var(--bg));--line:color-mix(in srgb,var(--fg) 8%,transparent);--edge:color-mix(in srgb,var(--fg) 15%,transparent);--card:var(--tedix-surface,var(--bg));font:14px var(--tedix-font,system-ui,sans-serif);color:var(--fg);scrollbar-width:thin;scrollbar-color:var(--edge) transparent}*{box-sizing:border-box}body{margin:0;padding:0!important;background:var(--bg)}button,input,select{font:inherit;color:inherit}[hidden]{display:none!important}:focus-visible{outline:2px solid var(--pri);outline-offset:1px}.doc-top{position:sticky;top:0;z-index:3;display:flex;align-items:center;background:var(--bg);border-bottom:1px solid transparent;transition:border-color .12s}.doc-top[data-scrolled]{border-color:var(--line)}.doc-toolbar{flex:1;min-width:0;display:flex;align-items:center;gap:2px;flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;padding:6px 6px 6px 10px;background:var(--bg)}.doc-toolbar>*{flex:none}.doc-table{display:contents}.doc-toolbar button,.doc-toolbar select,.doc-menu button,.doc-status button{height:29px;min-width:29px;display:inline-grid;place-items:center;padding:0 6px;border:0;border-radius:6px;background:none;cursor:pointer;transition:background .12s var(--ease),transform .12s var(--ease)}:is(button,select):hover:not(:disabled){background:var(--hov)}button:active:not(:disabled){background:var(--act);transform:scale(.94)}:is(button,select):disabled{opacity:.38;cursor:default}button[aria-pressed=true]{background:var(--act);color:var(--pri)}.doc-sep{flex:none;width:1px;height:16px;margin:0 5px;background:var(--edge)}.doc-readonly{padding:0 8px;font-size:12px;color:var(--mut)}.doc-page{min-height:calc(100vh - 60px);max-width:calc(700px + 2*clamp(20px,5.5vw,52px));margin:0 auto;padding:22px clamp(20px,5.5vw,52px) min(40vh,300px)}.doc-skel{animation:doc-fade .3s .25s both}.doc-skel i{display:block;height:12px;margin-bottom:15px;border-radius:6px;background:var(--act)}.doc-skel i:first-child{width:45%;height:26px;margin-bottom:24px}.doc-skel i:last-child{width:60%}@keyframes doc-fade{from{opacity:0}}@keyframes doc-in{from{opacity:0;transform:scale(.96)}}.doc-status,.doc-link,.doc-menu{position:fixed;background:var(--card);border:1px solid var(--edge);box-shadow:0 6px 22px #0002;animation:doc-in .16s var(--ease)}.doc-status{top:48px;right:12px;z-index:4;max-width:min(380px,calc(100% - 24px));display:flex;flex-wrap:wrap;gap:4px 8px;align-items:center;padding:5px 11px;border-radius:14px;font-size:12px;line-height:1.45;color:var(--mut)}.doc-status:empty{display:none}.doc-status[data-error=true]{color:var(--danger)}.doc-status button{height:24px;color:var(--fg);background:var(--hov)}.doc-link,.doc-menu{z-index:5;padding:5px;border-radius:10px;transform-origin:0 0}.doc-link{display:flex;gap:4px}.doc-link input{width:min(250px,60vw);height:29px;padding:0 8px;border:0;border-radius:6px;background:var(--hov)}.doc-link button{height:29px;padding:0 10px;border:0;border-radius:6px;background:var(--pri);color:var(--tedix-on-primary,HighlightText);cursor:pointer}.doc-menu{display:grid;min-width:180px}.doc-menu button{justify-content:start;padding:0 9px}.doc-menu div{display:flex;gap:2px}.doc-slash{width:272px;max-height:min(320px,60vh);overflow-y:auto}.doc-slash button{display:flex;gap:10px;align-items:center;height:auto!important;padding:5px 8px!important}.doc-tile{flex:none;display:grid;place-items:center;width:30px;height:30px;border-radius:7px;background:var(--bg);box-shadow:inset 0 0 0 1px var(--line);color:color-mix(in srgb,var(--fg) 72%,transparent);font-size:12px;font-weight:600}.doc-mi{flex:1;text-align:left}.doc-md{font:11.5px var(--tedix-font-mono,ui-monospace,monospace);color:var(--mut)}.doc-mempty{padding:10px;color:var(--mut)}.doc-table-grid{display:grid!important;grid-template-columns:repeat(8,16px);gap:3px;padding:6px;outline:0}.doc-table-grid i{width:16px;height:16px;border-radius:3px;box-shadow:inset 0 0 0 1px var(--edge);cursor:pointer}.doc-table-grid i.on{background:color-mix(in srgb,var(--pri) 22%,transparent);box-shadow:inset 0 0 0 1px var(--pri)}.doc-table-picker p{margin:2px 6px;font-size:12px;color:var(--mut);text-align:center}.doc-table-picker .doc-table-title{font-weight:550;text-align:left}.doc-table-pill{position:absolute;z-index:2;display:grid;place-items:center;padding:0;border:1px solid var(--edge);border-radius:6px;background:var(--card);color:var(--mut);font-size:11px;line-height:1;cursor:pointer}.doc-table-pill.col{width:24px;height:12px}.doc-table-pill.row{width:12px;height:24px}.doc-table-pill:hover{color:var(--fg);border-color:var(--pri)}.doc-table-add{position:absolute;z-index:1;display:grid;place-items:center;padding:0;border:0;border-radius:4px;background:var(--hov);color:var(--mut);opacity:0;transition:opacity .12s;cursor:pointer}.doc-table-add.row{height:14px}.doc-table-add.col{width:14px}.doc-table-add:hover{opacity:1;color:var(--fg)}.doc-table-menu .doc-danger{color:var(--danger)}.doc-gutter{position:absolute;z-index:2;display:flex;gap:1px;opacity:0;transition:opacity .14s}.doc-gutter.on{opacity:1}.doc-gutter button{display:grid;place-items:center;width:22px;height:24px;padding:0;border:0;border-radius:5px;background:none;color:color-mix(in srgb,var(--fg) 35%,transparent);cursor:pointer}.doc-gutter .doc-handle{width:18px;cursor:grab}.doc-gutter button:hover{background:var(--hov);color:var(--fg)}.doc-grip-hover{background:color-mix(in srgb,var(--pri) 6%,transparent);border-radius:6px}.doc-drop{position:absolute;z-index:2;height:2px;border-radius:1px;background:var(--pri);pointer-events:none}.doc-drop:before{content:"";position:absolute;left:-8px;top:-3px;width:8px;height:8px;border-radius:50%;box-sizing:border-box;border:2px solid var(--pri);background:var(--bg)}.doc-ghost{position:fixed;z-index:6;max-height:240px;overflow:hidden;padding:4px 10px;border-radius:10px;background:var(--card);box-shadow:0 10px 30px #0003;opacity:.96;pointer-events:none;-webkit-mask-image:linear-gradient(#000 80%,transparent);mask-image:linear-gradient(#000 80%,transparent)}.doc-ghost>*{margin:0!important}.doc-ghost-count{position:absolute;top:6px;right:8px;min-width:20px;height:20px;padding:0 6px;border-radius:10px;background:var(--pri);color:var(--tedix-on-primary,HighlightText);font-size:11px;line-height:20px;text-align:center}.doc-dragging{opacity:.28;transition:opacity .16s}.doc-block-selected{background:color-mix(in srgb,var(--pri) 12%,transparent);border-radius:6px}.doc-block-menu{width:252px}.doc-block-menu p{margin:4px 9px 2px;font-size:11px;color:var(--mut)}.doc-turn{display:grid!important;grid-template-columns:repeat(5,1fr);gap:4px;padding:4px}.doc-turn button{height:36px!important;justify-content:center!important;font-size:12px;font-weight:600;box-shadow:inset 0 0 0 1px var(--line)}.doc-turn button[aria-current=true]{color:var(--pri);box-shadow:inset 0 0 0 1.5px var(--pri)}.doc-block-menu button:not(.doc-turn button){display:flex!important;justify-content:space-between!important;gap:12px}.doc-block-menu kbd{font:inherit;font-size:11.5px;color:var(--mut)}.doc-block-menu .doc-danger:hover{background:color-mix(in srgb,var(--danger) 12%,transparent);color:var(--danger)}.doc-colors{width:248px;padding:4px 8px 10px}.doc-colors p{margin:0;padding:7px 2px 5px;font-size:11.5px;font-weight:550;color:var(--mut)}.doc-swatches{display:grid!important;grid-template-columns:repeat(5,1fr);gap:6px;padding:0 2px}.doc-menu .doc-swatch{aspect-ratio:1;width:auto;height:auto!important;min-width:0;padding:0;border:0;border-radius:8px;display:flex;align-items:center;justify-content:center;font-weight:620;font-size:14px;background:var(--bg);box-shadow:inset 0 0 0 1px var(--line);transition:transform .12s var(--ease),box-shadow .12s var(--ease)}.doc-menu .doc-swatch:hover{transform:scale(1.07)}.doc-menu .doc-swatch.on{box-shadow:inset 0 0 0 1px var(--line),0 0 0 2px var(--card),0 0 0 3.5px var(--pri)}.doc-menu .doc-swatch.none{background:linear-gradient(135deg,transparent calc(50% - .75px),var(--mut) calc(50% - .75px),var(--mut) calc(50% + .75px),transparent calc(50% + .75px)),var(--bg)}.doc-paint{position:relative;display:grid;place-items:center;width:22px;height:22px}.doc-paint svg{position:relative}.doc-paint-fill{position:absolute;inset:2px 1px;border-radius:5px;background:var(--paint-fill,transparent)}.doc-paint-bar{position:absolute;left:4px;right:4px;bottom:1px;height:2.5px;border-radius:2px;background:var(--paint-text,transparent)}.doc-keys{position:fixed;inset:0;z-index:80;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(12,12,16,.28);backdrop-filter:blur(3px)}.doc-sheet{width:min(620px,100%);max-height:min(78vh,680px);overflow-y:auto;padding:22px 24px 18px;background:var(--card);border-radius:14px;box-shadow:0 12px 40px #0003}.doc-sheet h2{margin:0 0 4px;font-size:15px;font-weight:620}.doc-sheet .doc-sub{margin:0 0 16px;color:var(--mut);font-size:12.5px}.doc-sheet-cols{display:grid;grid-template-columns:1fr 1fr;gap:0 32px}@media(max-width:580px){.doc-sheet-cols{grid-template-columns:1fr}}.doc-sheet h3{margin:14px 0 4px;font-size:11.5px;font-weight:550;color:var(--mut)}.doc-krow{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:32px;border-bottom:1px solid var(--line);font-size:13px;line-height:20px}.doc-krow:last-child{border-bottom:0}.doc-chips{display:flex;gap:4px;flex:none}.doc-chip{display:inline-flex;align-items:center;justify-content:center;height:22px;min-width:22px;padding:0 6px;border-radius:6px;background:var(--hov);box-shadow:inset 0 -1px 0 var(--edge);font-size:12px}.doc-chip.md{font:11.5px var(--tedix-font-mono,ui-monospace,monospace)}.doc-slash button[aria-selected=true]{background:var(--act)}.doc-menu hr{width:100%;height:0;border:0;border-top:1px solid var(--line);margin:4px 0}.tiptap{outline:0;font-size:16px;line-height:1.62;min-height:50vh;caret-color:var(--pri);overflow-wrap:anywhere}.tiptap>:first-child{margin-top:0}.tiptap p{margin:0 0 .8em}.tiptap h1{font-size:1.875em;line-height:1.22;font-weight:680;letter-spacing:-.024em;margin:1.3em 0 .4em}.tiptap h2{font-size:1.4em;line-height:1.3;font-weight:640;letter-spacing:-.016em;margin:1.3em 0 .35em}.tiptap h3{font-size:1.15em;line-height:1.4;font-weight:620;margin:1.2em 0 .3em}.tiptap .doc-title{font-size:2.3em;font-weight:700}.tiptap [data-hint]:before{content:attr(data-hint);float:left;height:0;pointer-events:none;color:var(--mut);opacity:.65}.tiptap blockquote{margin:0 0 .8em;padding-left:14px;border-left:2px solid var(--edge);color:color-mix(in srgb,var(--fg) 72%,transparent)}.tiptap pre{font:13px/1.55 var(--tedix-font-mono,ui-monospace,monospace);background:var(--hov);margin:0 0 1em;padding:12px 14px;border-radius:8px;white-space:pre-wrap}.tiptap code{font-family:var(--tedix-font-mono,ui-monospace,monospace);font-size:.9em}.tiptap :not(pre)>code{background:var(--act);padding:.1em .3em;border-radius:4px}.tiptap hr{border:0;border-top:1px solid var(--edge);margin:1.6em 0}.tiptap sup,.tiptap sub{font-size:.75em;line-height:0}
.tiptap ul,.tiptap ol{margin:0 0 .8em;padding-left:1.5em}.tiptap li p{margin:0 0 .2em}.tiptap ul[data-type=taskList]{list-style:none;padding-left:0}.tiptap li[data-checked]{display:flex;gap:9px}.tiptap li[data-checked]>div{flex:1}.tiptap li[data-checked=true]>div{color:var(--mut)}.tiptap input[type=checkbox]{appearance:none;display:grid;place-content:center;width:16px;height:16px;margin:5px 0 0;border:1.5px solid color-mix(in srgb,var(--fg) 34%,transparent);border-radius:4.5px;cursor:pointer;transition:background .12s}.tiptap input:checked{background:var(--pri);border-color:var(--pri)}.tiptap input:checked:after{content:"";width:8px;height:4px;margin-top:-2px;border:solid var(--tedix-on-primary,HighlightText);border-width:0 0 2px 2px;transform:rotate(-45deg)}.tiptap table{border-collapse:separate;border-spacing:0;table-layout:fixed;width:100%;margin:0 0 1em;border:1px solid var(--edge);border-radius:8px;overflow:hidden}.tiptap th,.tiptap td{border:solid var(--line);border-width:0 1px 1px 0;min-width:60px;padding:7px 10px;position:relative;vertical-align:top;text-align:left}.tiptap :is(th,td):last-child{border-right:0}.tiptap tr:last-child>*{border-bottom:0}.tiptap th{background:color-mix(in srgb,var(--fg) 3.5%,transparent);font-weight:600}.tiptap :is(th,td) p{margin:0}.tiptap .selectedCell:after{content:"";position:absolute;inset:0;background:color-mix(in srgb,var(--pri) 12%,transparent);pointer-events:none}.tiptap .column-resize-handle{position:absolute;right:0;top:0;bottom:0;width:3px;background:var(--pri)}.tiptap img{max-width:100%;height:auto;border-radius:6px}@media(max-width:600px){.tiptap .tableWrapper{overflow-x:auto}.tiptap table{table-layout:auto}.tiptap>table{display:block;overflow-x:auto}.tiptap :is(th,td){overflow-wrap:break-word;min-width:84px;max-width:240px}}.tiptap .ProseMirror-selectednode{outline:2px solid var(--pri)}.tiptap aside,.tiptap [data-type=details]{margin:0 0 1em;padding:11px 14px;border-radius:8px;background:var(--hov)}.tiptap [data-type=details]{display:flex;gap:6px}.tiptap [data-type=details]>button{flex:none;width:22px;height:26px;border:0;border-radius:5px;background:none;cursor:pointer}.tiptap [data-type=details]>button:before{content:"▸"}.tiptap .is-open>button:before{content:"▾"}.tiptap [data-type=details]>div{flex:1;min-width:0}.tiptap summary{list-style:none;font-weight:600}.tiptap :is(aside,[data-type=detailsContent])>:last-child{margin-bottom:0}.tiptap a{color:var(--pri);text-decoration:underline}@keyframes doc-mark{0%{background:transparent}10%,50%{background:color-mix(in srgb,var(--pri) 17%,transparent)}to{background:transparent}}@keyframes doc-wash{0%{background:transparent}20%{background:color-mix(in srgb,var(--pri) 6.5%,transparent)}to{background:transparent}}@keyframes doc-rise{from{transform:translateY(5px)}}.doc-landed-words{border-radius:3px;animation:doc-mark 1.9s var(--ease) both}.doc-landed{border-radius:7px;animation:doc-wash 1.3s var(--ease) both,doc-rise .28s var(--ease) both}@keyframes doc-tick{0%{opacity:0}15%{opacity:1}to{opacity:0}}@keyframes doc-ghost{0%{opacity:.85;filter:none;max-height:6em}to{opacity:0;filter:blur(1.5px);max-height:0}}.doc-removed{display:inline-block;width:2px;height:1.1em;margin:0 1px;vertical-align:text-bottom;border-radius:1px;background:color-mix(in srgb,var(--pri) 70%,transparent);animation:doc-tick 1.1s var(--ease) both;pointer-events:none}.doc-removed-block{display:block;overflow:hidden;white-space:pre-wrap;color:var(--mut);animation:doc-ghost .22s ease-out both;pointer-events:none}@media(prefers-reduced-motion:reduce){.doc-landed,.doc-landed-words{animation:none;background:color-mix(in srgb,var(--pri) 14%,transparent)}}@media(pointer:coarse){.doc-toolbar button,.doc-toolbar select,.doc-menu button,.doc-link input,.doc-link button{height:44px;min-width:44px}.doc-status{top:62px}}`;

const featureCss = `
.doc-figure-notice{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;padding:6px 12px;border-block:1px solid var(--edge);background:var(--card);overflow-wrap:anywhere}.doc-figure-notice button{min-height:32px;padding:4px 8px;border:1px solid var(--edge);border-radius:6px;background:var(--bg);cursor:pointer}@media(pointer:coarse){.doc-figure-notice button{min-height:44px}}
.tiptap li[data-checked]>div{min-width:0}
.doc-task-progress{display:block;max-width:100%;margin:2px 0 5px;padding:3px 8px;border:1px solid var(--edge);border-radius:5px;background:var(--card);color:var(--fg);font:inherit;font-size:.78em;text-align:start;cursor:pointer;overflow-wrap:anywhere}
.doc-task-progress:hover{background:var(--hov)}
@media(pointer:coarse){.doc-task-progress{min-height:44px}}

.doc-link{display:grid;grid-template-columns:auto auto;max-width:calc(100vw - 16px)}.doc-link-actions{grid-column:1/-1;display:flex;gap:4px}.doc-link .doc-link-actions button{background:none;color:inherit}.doc-link .doc-link-actions button:hover{background:var(--hov)}
.doc-find{position:fixed;top:50px;right:16px;z-index:5;display:grid;gap:4px;width:min(400px,calc(100vw - 32px));padding:6px;border:1px solid var(--edge);border-radius:10px;background:var(--card);box-shadow:0 6px 22px #0002}
.doc-find div{display:flex;gap:2px;align-items:center}
.doc-find input{flex:1;min-width:0;height:29px;padding:0 8px;border:0;border-radius:6px;background:var(--hov)}
.doc-find span{flex:none;padding:0 6px;font-size:12px;color:var(--mut);font-variant-numeric:tabular-nums}
.doc-find button{flex:none;display:inline-grid;place-items:center;height:29px;min-width:29px;padding:0 7px;border:0;border-radius:6px;background:none;cursor:pointer}
.doc-found{background:color-mix(in srgb,#f5c400 38%,transparent);border-radius:2px}.doc-found.on{background:color-mix(in srgb,#ff8a00 62%,transparent)}
.doc-menu{z-index:7}
.doc-slash{width:min(272px,calc(100vw - 16px));overscroll-behavior:contain}
@media(pointer:coarse){.doc-slash button{min-height:44px}}
.doc-insert-description{display:block;margin-top:2px;font-size:12px;line-height:1.35;color:var(--mut)}
.doc-more-menu{width:min(280px,calc(100vw - 16px));max-height:calc(100dvh - var(--doc-more-top, 8px) - 8px);display:block;overflow-y:auto;overscroll-behavior:contain}
.doc-more-menu .doc-menu-group{display:grid;gap:0}
.doc-menu-group+.doc-menu-group,.doc-menu-group+button{border-top:1px solid var(--line);margin-top:4px;padding-top:4px}
.doc-menu-group p{margin:4px 9px 2px;font-size:12px;font-weight:600;color:var(--mut)}
.doc-more-menu button{min-height:29px;height:auto;text-align:start}
.doc-more-menu>:is(button,.doc-words){width:100%}
@media(pointer:coarse){.doc-more-menu button{min-height:44px}}
.doc-words{margin:0;padding:6px 9px 4px;font-size:12px;color:var(--mut)}
.doc-appearance .doc-look-open{width:100%;margin-top:10px;padding:0 9px;height:32px;text-align:left}.doc-footer{display:block;margin-top:10px;font-size:12px;color:var(--mut)}.doc-footer input{width:100%;height:29px;margin-top:4px;padding:0 8px;border:0;border-radius:6px;background:var(--hov);color:var(--fg);font-size:13px}
.tiptap ol ol{list-style:lower-alpha}.tiptap ol ol ol{list-style:lower-roman}.tiptap ol ol ol ol{list-style:decimal}
.tiptap [data-resize-container].ProseMirror-selectednode{outline:0}.tiptap .ProseMirror-selectednode img{outline:2px solid var(--pri);outline-offset:1px}
@media(pointer:coarse){.doc-find :is(input,button){height:44px;min-width:44px}}
[data-doc-page-break]{margin:1.5em 0;border-top:1px dashed var(--edge);color:var(--mut);font-size:12px;text-align:center}
[data-doc-page-break]::after{content:"Page break"}
.doc-contents{margin:0 0 1em;display:grid;justify-items:start}.doc-contents a{color:inherit;text-decoration:none;cursor:pointer;padding:.15em 0;border-radius:4px}.doc-contents a:hover{text-decoration:underline}.doc-contents a[data-level="2"]{margin-left:1.5em}.doc-contents a[data-level="3"]{margin-left:3em}.doc-contents p{color:var(--mut);margin:0}.doc-contents.ProseMirror-selectednode{outline:2px solid var(--pri);outline-offset:4px;border-radius:4px}
.doc-picture-bar{position:absolute;z-index:3;transform:translateX(-50%);display:flex;gap:2px;padding:3px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--fg);box-shadow:0 4px 14px #0002}.doc-picture-bar[hidden]{display:none}.doc-picture-bar button{min-width:28px;height:28px;padding:0 6px;border:0;border-radius:5px;background:none;color:inherit;font:inherit;font-size:13px;display:grid;place-items:center;cursor:pointer}.doc-picture-bar button:is(:hover,[aria-pressed=true]){background:color-mix(in srgb,currentColor 9%,transparent)}
@media(pointer:coarse){.doc-picture-bar button{min-width:44px;height:44px}}
.tiptap [data-resize-container]:has(img[style*="center"]){justify-content:center}.tiptap [data-resize-container]:has(img[style*="right"]){justify-content:flex-end}
.tiptap .doc-caption{font-size:.875em;color:var(--mut)}
@media(pointer:coarse){
	.tiptap[contenteditable=true] li[data-checked]>label{display:grid;justify-items:center;align-items:start;flex:0 0 32px;min-height:32px;cursor:pointer}
}
[data-doc-workspace-file]{display:grid;place-items:center;height:clamp(180px,40vw,300px);margin:12px 0;border:1px solid var(--line);border-radius:8px;color:var(--mut)}
.doc-page{transition:max-width .32s var(--ease)}
.doc-page[data-typeface=sans] .tiptap{font-family:var(--tedix-font,system-ui,sans-serif);font-size:16px;line-height:1.65}
.doc-page[data-typeface=serif] .tiptap{font-family:ui-serif,Georgia,Cambria,"Times New Roman",serif;font-size:18px;line-height:1.6}
.doc-page[data-typeface=mono] .tiptap{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:14.5px;line-height:1.7}
.doc-page[data-wide=true]{max-width:calc(980px + 2*clamp(20px,5.5vw,52px))}
.doc-pinned{display:flex;gap:2px;margin:0 -6px 0 auto;padding-right:6px;position:sticky;right:-6px;background:var(--bg)}.doc-pinned::before{content:"";position:absolute;inset:0 100% 0 auto;width:16px;background:linear-gradient(to right,transparent,var(--bg));pointer-events:none}.doc-toolbar .doc-appearance-button{font-weight:650;letter-spacing:-.04em}
.doc-toolbar .doc-insert-button{display:none}
@media(max-width:${PHONE_WIDTH - 1}px){
  .doc-toolbar .doc-insert-button{display:inline-grid;min-width:44px;min-height:44px}
  .doc-toolbar>*,.doc-pinned>*{order:1;flex:none}
  .doc-toolbar>[data-phone-first],.doc-pinned>.doc-comments-button{order:0}
  .doc-toolbar>.doc-pinned{display:contents}
  .doc-pinned>.doc-more{order:2;position:sticky;right:0;background:var(--bg)}
  .doc-pinned>.doc-more::before{content:"";position:absolute;inset:0 100% 0 auto;width:16px;background:linear-gradient(to right,transparent,var(--bg));pointer-events:none}
}
.tiptap :is(h1,h2,h3){scroll-margin-top:64px}
.doc-headings{width:min(300px,calc(100vw - 16px));max-height:min(420px,70vh);overflow-y:auto}.doc-headings button{display:block;width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left}.doc-headings [data-level="2"]{padding-left:22px}.doc-headings [data-level="3"]{padding-left:35px;color:var(--mut)}.doc-headings [aria-current=true]{color:var(--pri)}
.doc-appearance{position:fixed;width:280px;padding:10px}.doc-appearance-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}.doc-appearance-grid button{height:58px;display:flex;flex-direction:column;align-items:flex-start;justify-content:space-between;padding:9px}.doc-appearance-grid button[aria-pressed=true]{box-shadow:inset 0 0 0 1.5px var(--pri)}.doc-appearance-grid small{font-size:10px;color:var(--mut)}.doc-wide{width:100%;margin-top:8px;display:flex!important;grid-template-columns:1fr auto!important;justify-content:space-between!important;padding:0 9px!important}.doc-wide i{width:28px;height:16px;border-radius:9px;background:var(--edge);position:relative}.doc-wide i:after{content:"";position:absolute;width:12px;height:12px;left:2px;top:2px;border-radius:50%;background:var(--bg);transition:transform .18s var(--ease)}.doc-wide[aria-pressed=true]{background:none;color:inherit}.doc-wide:hover{background:var(--hov)}
.doc-wide[aria-pressed=true] i{background:var(--pri)}.doc-wide[aria-pressed=true] i:after{transform:translateX(12px)}
.doc-outline{position:fixed;z-index:2;right:14px;top:50%;transform:translateY(-50%);max-height:64vh;padding:8px 0;display:flex;flex-direction:column;align-items:flex-end;overflow:auto;filter:drop-shadow(0 8px 18px transparent);transition:padding .16s var(--ease),background .16s,filter .16s;border-radius:10px}.doc-outline:hover,.doc-outline:focus-within{padding:9px;background:var(--card);filter:drop-shadow(0 8px 18px color-mix(in srgb,var(--fg) 18%,transparent))}.doc-outline button{border:0;background:none;min-height:22px;padding:0;display:flex;align-items:center;justify-content:flex-end;gap:9px;cursor:pointer;color:var(--mut)}.doc-outline i{display:block;height:2px;width:var(--dash);background:currentColor;border-radius:2px;opacity:.46;transition:opacity .14s,transform .14s}.doc-outline button[aria-current=true]{color:var(--pri)}.doc-outline button[aria-current=true] i{opacity:1;transform:scaleY(1.5)}.doc-outline span{display:none;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px;line-height:1.35}.doc-outline:hover span,.doc-outline:focus-within span{display:block}.doc-outline:hover i,.doc-outline:focus-within i{order:2}
.doc-agent-caret{position:fixed;z-index:4;width:2px;min-height:8px;background:var(--pri);opacity:0;pointer-events:none;transition:left .28s var(--ease),top .28s var(--ease),height .28s var(--ease),opacity .35s}.doc-agent-caret.on{opacity:.85;transition:left .28s var(--ease),top .28s var(--ease),height .28s var(--ease),opacity .12s}
`;

const DOC_CHROME_DE = {
	"Doc gadget": "Dokumenteditor",
	"Document formatting": "Dokument formatieren",
	"Link URL": "Linkadresse",
	"Paste or type a link": "Link einfügen oder eingeben",
	Apply: "Übernehmen",
	Open: "Öffnen",
	Copy: "Kopieren",
	Remove: "Entfernen",
	"Find and replace": "Suchen und ersetzen",
	More: "Mehr",
	Insert: "Einfügen",
	Block: "Block",
	"Add below": "Darunter einfügen",
	"Add a block below · ⌥-click adds one above":
		"Block darunter einfügen · Mit ⌥-Klick darüber einfügen",
	"Drag to move, or click for block options":
		"Zum Verschieben ziehen oder für Blockoptionen klicken",
	"Drag to move · Click for options":
		"Ziehen zum Verschieben · Klicken für Optionen",
	"Insert table": "Tabelle einfügen",
	Table: "Tabelle",
	Column: "Spalte",
	Row: "Zeile",
	"Add row": "Zeile hinzufügen",
	"Add column": "Spalte hinzufügen",
	"Text color and highlight": "Textfarbe und Hervorhebung",
	"Document page": "Dokumentseite",
	"Save status": "Speicherstatus",
};

export function mountDocLayout(root: HTMLElement) {
	const style = document.createElement("style");
	style.textContent =
		css +
		featureCss +
		OFFICE_FIGURE_CSS +
		EDITOR_SAVE_STATUS_CSS +
		`.tiptap mark:not([data-color]){color:inherit;background-color:${documentColorCss(DEFAULT_HIGHLIGHT, "highlight")}}`;
	document.head.append(style);
	root.innerHTML = `<main aria-label="Doc gadget"><div class="doc-top"><div class="doc-toolbar" role="toolbar" aria-label="Document formatting"></div>${EDITOR_SAVE_STATUS}</div><div class="doc-status" role="status" aria-live="polite"></div><form class="doc-link" hidden><input type="text" aria-label="Link URL" placeholder="Paste or type a link"><button type="submit">Apply</button><span class="doc-link-actions" hidden><button type="button" name="open">Open</button><button type="button" name="copy">Copy</button><button type="button" name="remove">Remove</button></span></form><div class="doc-find" role="search" aria-label="Find and replace" hidden></div><div class="doc-menu doc-more-menu" role="menu" aria-label="More" hidden></div><div id="doc-insert-list" class="doc-menu doc-slash" role="listbox" tabindex="-1" aria-label="Insert" hidden></div><div class="doc-menu doc-block-menu" role="menu" aria-label="Block" hidden></div><div class="doc-gutter" hidden><button type="button" class="doc-add" aria-label="Add below" title="Add a block below · ⌥-click adds one above"><svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg></button><button type="button" class="doc-handle" aria-label="Drag to move, or click for block options" title="Drag to move · Click for options"><svg viewBox="0 0 10 16" width="10" height="16" fill="currentColor"><circle cx="2.5" cy="3.5" r="1.3"/><circle cx="7.5" cy="3.5" r="1.3"/><circle cx="2.5" cy="8" r="1.3"/><circle cx="7.5" cy="8" r="1.3"/><circle cx="2.5" cy="12.5" r="1.3"/><circle cx="7.5" cy="12.5" r="1.3"/></svg></button></div><i class="doc-drop" hidden></i><div class="doc-ghost" hidden></div><div class="doc-menu doc-table-picker" role="dialog" aria-label="Insert table" hidden></div><div class="doc-menu doc-table-menu" role="menu" aria-label="Table" hidden></div><button type="button" class="doc-table-pill col" title="Column" aria-label="Column" hidden>⋯</button><button type="button" class="doc-table-pill row" title="Row" aria-label="Row" hidden>⋮</button><button type="button" class="doc-table-add row" title="Add row" aria-label="Add row" hidden>+</button><button type="button" class="doc-table-add col" title="Add column" aria-label="Add column" hidden>+</button><div class="doc-menu doc-colors" role="dialog" aria-label="Text color and highlight" hidden></div><div class="doc-keys" hidden></div><input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden><section class="doc-page" aria-label="Document page"><div class="doc-skel"><i></i><i></i><i></i><i></i><i></i></div></section></main>`;
	if (isGermanOsLocale())
		root.innerHTML = editorChrome(root.innerHTML, DOC_CHROME_DE);
	const main = root.querySelector("main")!;
	const appearanceMenu = document.createElement("div");
	appearanceMenu.className = "doc-menu doc-appearance";
	appearanceMenu.setAttribute("role", "dialog");
	appearanceMenu.setAttribute(
		"aria-label",
		germanCopy(
			"Typeface, width, page footer, company look",
			"Schrift, Breite, Fußzeile und Erscheinungsbild",
		),
	);
	appearanceMenu.hidden = true;
	const outline = document.createElement("nav");
	outline.className = "doc-outline";
	outline.setAttribute(
		"aria-label",
		germanCopy("Document outline", "Dokumentgliederung"),
	);
	outline.hidden = true;
	const headingsMenu = document.createElement("div");
	headingsMenu.className = "doc-menu doc-headings";
	headingsMenu.setAttribute("role", "navigation");
	headingsMenu.setAttribute(
		"aria-label",
		germanCopy("Headings", "Überschriften"),
	);
	headingsMenu.hidden = true;
	const agentCaret = document.createElement("i");
	agentCaret.className = "doc-agent-caret";
	agentCaret.setAttribute("aria-hidden", "true");
	main.append(appearanceMenu, outline, headingsMenu, agentCaret);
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
		linkActions = get(".doc-link-actions"),
		findBar = get(".doc-find"),
		imageInput = get<HTMLInputElement>("input[type=file]");
	return {
		style,
		get,
		appearanceMenu,
		outline,
		headingsMenu,
		agentCaret,
		saveStatus,
		status,
		page,
		toolbar,
		menu,
		slash,
		colors,
		blockMenu,
		handle,
		addButton,
		gutter,
		ghost,
		tablePicker,
		tableMenu,
		tablePills,
		drop,
		shortcuts,
		linkForm,
		linkInput,
		linkActions,
		findBar,
		imageInput,
	};
}
