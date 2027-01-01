import { errorMessage } from "@/lib/orpc-error";
import { invisibleRows } from "@tedix/api-contract/utils/workbook-filter";
import { omittedPivotRows } from "@tedix/api-contract/utils/os-workbook-pivot";
import { germanCopy } from "@/shared/os-copy-de";
import {
	workbookCellLink,
	workbookLinkLocation,
} from "@tedix/api-contract/utils/workbook-links";
import { columnLabel } from "../lib/sheet-grid";
import { myFilterRows } from "../lib/sheet-my-filter";
import { iconButton } from "./editor-icons";
import { editorChrome } from "./editor-locale";
import {
	EDITOR_SAVE_STATUS,
	EDITOR_SAVE_STATUS_CSS,
} from "./editor-save-status";
import { createSheetChrome } from "./sheet-chrome";
import { blankColumn, createSheetDraft, pad } from "./sheet-draft";
import { createSheetFormulaEditor } from "./sheet-formula-editor";
import { createSheetFilters } from "./sheet-filters";
import { sharedFilterActionLabel } from "./sheet-menu-definitions";
import { createSheetMenus } from "./sheet-menus";
import { createSheetFind } from "./sheet-find";
import { chartSettingsMarkup, createSheetCharts } from "./sheet-charts";
import { createSheetComments, SHEET_COMMENTS_CSS } from "./sheet-comments";
import { createSheetCommands } from "./sheet-commands";
import { bindSheetGridEvents } from "./sheet-grid-events";
import { outputAssetDigest } from "@tedix/api-contract/utils/os-output-assets";
import { columnLeft, HEAD, INDEX, ROW } from "./sheet-grid-metrics";
import { createSheetGridPaint } from "./sheet-grid-paint";
import { createSheetGridSelection } from "./sheet-grid-selection";
import { createSheetState } from "./sheet-state";
import { mountPeoplePlaces } from "./people-places";
import { createSheetSync } from "./sheet-sync";
import type { SheetClientBridge } from "./sheet-sync-types";
import { bindTouchPresses } from "./sheet-touch-press";
import { SHEET_MONTHLY_CSS } from "./sheet-monthly";
import {
	bindPivotRows,
	PIVOT_ROWS_CSS,
	pivotRowsButton,
	pivotRowsMarkup,
} from "./sheet-pivot-rows";

/** Icons only the Sheet toolbar uses, drawn like the shared editor icons. */
const ICONS = {
	bold: "M5 3h4a2.5 2.5 0 0 1 0 5H5zM5 8h4.5a2.5 2.5 0 0 1 0 5H5z",
	italic: "M7 3h4M5 13h4M9.5 3l-3 10",
	underline: "M4.5 3v4.5a3.5 3.5 0 0 0 7 0V3M3.5 13.5h9",
	strike:
		"M2.5 8h11M11 5.2C10.6 3.9 9.5 3 8 3 6.3 3 5 4 5 5.4c0 .5.1.9.4 1.2M5 10.8c.4 1.3 1.5 2.2 3 2.2 1.7 0 3-1 3-2.4",
	textColor: "M4.5 11 8 2.5l3.5 8.5M5.8 8h4.4",
	fillColor: "M3 8.5 8 3.5l4 4L7.5 12a1.4 1.4 0 0 1-2 0zM6.5 2 8 3.5",
	sum: "M12 4V3H4l4 5-4 5h8v-1",
	more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
	help: "M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM6.2 6.2a1.9 1.9 0 1 1 2.9 1.6c-.7.4-1.1.8-1.1 1.6M8 11.6h.01",
} as const;
const glyph = (name: keyof typeof ICONS) =>
	`<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICONS[name]}"/></svg>`;
const sheetButton = (attrs: string, label: string, name: keyof typeof ICONS) =>
	`<button type="button" ${attrs} class="icon" title="${label}" aria-label="${label}">${glyph(name)}</button>`;

const css = [
	SHEET_MONTHLY_CSS,
	PIVOT_ROWS_CSS,
	`:root{--bg:var(--tedix-bg,Canvas);--fg:var(--tedix-fg,CanvasText);--line:var(--tedix-border,color-mix(in srgb,var(--fg) 14%,transparent));--surface:var(--tedix-surface,color-mix(in srgb,var(--fg) 3%,var(--bg)));--muted:var(--tedix-muted,color-mix(in srgb,var(--fg) 6%,var(--bg)));--muted-fg:var(--tedix-muted-fg,color-mix(in srgb,var(--fg) 62%,var(--bg)));--primary:var(--tedix-primary,Highlight);--on-primary:var(--tedix-on-primary,HighlightText);--danger:var(--tedix-danger,#d92d20);--success:var(--tedix-success,#16a34a);--hover:color-mix(in srgb,var(--fg) 8%,transparent);--ease:cubic-bezier(.23,1,.32,1);font:13px var(--tedix-font,system-ui,sans-serif);color:var(--fg);background:var(--bg)}`,
	`*{box-sizing:border-box}html,body{height:100%}body{margin:0;padding:0!important;overflow:hidden}[hidden]{display:none!important}`,
	`button,input,select{font:inherit;color:inherit}`,
	`#pivot-range-notice{flex:none;display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;padding:6px 10px;border-bottom:1px solid var(--line);background:var(--surface);overflow-wrap:anywhere}#pivot-range-notice span{max-height:5em;overflow:auto}#extend-pivot{min-height:32px;padding:4px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg);cursor:pointer}#extend-pivot:hover:not(:disabled){background:var(--hover)}@media(pointer:coarse){#extend-pivot{min-height:44px}}`,
	`#pivot-dialog,#csv-dialog,#sort-dialog,#duplicate-dialog{width:min(360px,calc(100% - 24px));max-height:calc(100% - 24px);padding:16px;border:1px solid var(--line);border-radius:10px;background:var(--surface);color:var(--fg)}#pivot-dialog::backdrop,#csv-dialog::backdrop,#sort-dialog::backdrop,#duplicate-dialog::backdrop{background:rgb(0 0 0 / .3)}`,
	`#csv-form{display:grid;gap:10px}#csv-form h2,#csv-form p{margin:0}#csv-form h2{font-size:16px}#csv-form p,#csv-form small{color:var(--muted-fg);overflow-wrap:anywhere}#csv-form button{min-height:44px;padding:8px 12px;border:1px solid var(--line);border-radius:6px;background:var(--bg);text-align:start;cursor:pointer}#csv-form button:hover:not(:disabled){background:var(--hover)}#csv-form button:disabled{opacity:.5;cursor:default}#csv-form small{display:block;margin-top:2px}#csv-form .csv-cancel{justify-self:end}`,
	`.sheet-cleanup{width:min(520px,calc(100% - 24px));max-height:calc(100% - 24px);padding:16px;border:1px solid var(--line);border-radius:10px;background:var(--surface);color:var(--fg);overflow-wrap:anywhere}.sheet-cleanup::backdrop{background:rgb(0 0 0 / .3)}.sheet-cleanup h2,.sheet-cleanup h3,.sheet-cleanup p{margin:0 0 8px}.sheet-cleanup h2{font-size:16px}.sheet-cleanup h3{font-size:14px}.sheet-cleanup p{color:var(--muted-fg)}.cleanup-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr));gap:8px;margin:12px 0}.sheet-cleanup label{display:grid;gap:4px;min-width:0}.sheet-cleanup label:has(input){display:flex;align-items:center;gap:8px;min-height:32px}.sheet-cleanup section>div{padding:8px 0;border-top:1px solid var(--line)}.sheet-cleanup summary{cursor:pointer;padding:8px 0}.sheet-cleanup details label{margin-bottom:8px}.sheet-cleanup select,.sheet-cleanup button{min-height:36px;padding:4px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg)}.sheet-cleanup select{width:100%;min-width:0}.sheet-cleanup footer{position:sticky;bottom:-16px;background:var(--surface);display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;padding:8px 0 12px}.sheet-cleanup button{cursor:pointer}.sheet-cleanup button:last-child:not(:disabled){background:var(--primary);color:var(--on-primary)}.sheet-cleanup button:disabled{opacity:.55}@media(pointer:coarse){.sheet-cleanup select,.sheet-cleanup button,.sheet-cleanup label:has(input){min-height:44px}}`,
	`.sheet-options{display:grid;gap:10px}.sheet-options h2,.sheet-options p{margin:0}.sheet-options h2{font-size:16px}.sheet-options p{color:var(--muted-fg)}.sheet-options label{display:grid;gap:4px;min-width:0}.sheet-options label:has(input){display:flex;align-items:center;gap:6px}`,
	`.sheet-options select,.sheet-options button{min-height:32px;padding:4px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg)}.sheet-options select{width:100%;min-width:0}.sheet-options footer{display:flex;justify-content:flex-end;gap:8px}.sheet-options button{cursor:pointer}.sheet-options button[type=submit]{background:var(--primary);color:var(--on-primary)}#pivot-form #pivot-error{color:var(--danger)}@media(pointer:coarse){#sort-form button,#sort-form label,#duplicate-form label,#duplicate-form button{min-height:44px}}`,
	`#duplicate-columns{min-width:0;margin:0;border:1px solid var(--line);border-radius:6px;overflow-wrap:anywhere}#duplicate-form footer{flex-wrap:wrap}`,
	`.sheet-app{height:100%;display:flex;flex-direction:column;min-height:0;background:var(--bg);overflow-wrap:normal}`,
	`.sr,.hidden-field{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}`,
	`:focus-visible{outline:2px solid var(--primary);outline-offset:1px}`,
	// Keep the menu outside the groups that can overflow.
	`.bar{flex:none;display:flex;align-items:center;gap:4px;height:36px;padding:0 6px;border-bottom:1px solid var(--line)}`,
	`.toolbar{flex:1;min-width:0;display:flex;flex-wrap:nowrap;align-items:center;overflow-x:auto;scrollbar-width:none}.toolbar::-webkit-scrollbar{display:none}`,
	`.group{flex:none;display:flex;align-items:center;gap:1px}.group+.group{margin-left:4px;padding-left:4px;border-left:1px solid var(--line)}`,
	`.bar-end{flex:none;display:flex;align-items:center;gap:1px}`,
	`.bar[data-view-only] .group{display:none}`,
	`button.icon,label.icon{flex:none;display:inline-grid;place-items:center;position:relative;min-width:28px;height:28px;padding:0 5px;border:0;border-radius:6px;background:transparent;cursor:pointer;transition:background-color .12s var(--ease),transform .12s var(--ease),opacity .12s var(--ease)}`,
	`button.icon:hover:not(:disabled),label.icon:hover{background:var(--hover)}button.icon:active:not(:disabled){transform:scale(.94)}`,
	`button.icon:disabled{opacity:.4;cursor:default}button.icon[aria-pressed=true],button.icon[aria-expanded=true]{background:color-mix(in srgb,var(--primary) 18%,transparent)}`,
	`button.icon.text{font-size:11px;font-weight:600;font-variant-numeric:tabular-nums}`,
	`label.icon input[type=color]{position:absolute;inset:0;width:100%;height:100%;opacity:0;padding:0;border:0;cursor:pointer}label.icon:has(input:disabled){opacity:.4;cursor:default}label.icon:has(input:focus-visible){outline:2px solid var(--primary);outline-offset:1px}`,
	`label.icon svg{margin-top:-3px}.swatch{position:absolute;left:7px;right:7px;bottom:4px;height:3px;border-radius:1px;background:currentColor;pointer-events:none}.swatch.none{background:transparent;box-shadow:inset 0 0 0 1px var(--line)}`,
	`.toolbar select,.toolbar input[type=number]{flex:none;height:28px;padding:0 6px;border:1px solid transparent;border-radius:6px;background:transparent;transition:background-color .12s var(--ease),border-color .12s var(--ease)}`,
	`.toolbar select:hover:not(:disabled),.toolbar input[type=number]:hover:not(:disabled){background:var(--hover)}.toolbar select:disabled,.toolbar input:disabled{opacity:.4}`,
	`#number-format{width:90px}.bar-end .editor-save-status{min-width:72px}#font-size{width:44px;text-align:center}#font-family,#borders{max-width:145px}`,
	`.status{display:flex;align-items:center;gap:6px;max-width:260px;padding:0 6px;font-size:12px;color:var(--muted-fg);white-space:nowrap;transition:opacity .15s var(--ease)}.status span{overflow:hidden;text-overflow:ellipsis}`,
	`.status[data-state=idle]{padding:0}.status[data-state=error]{max-width:440px;color:var(--danger)}`,
	// Formula row.
	`.formula{flex:none;display:flex;align-items:center;height:28px;border-bottom:1px solid var(--line)}.formula input{height:100%;border:0;border-radius:0;background:transparent;padding:0 8px;outline-offset:-2px}`,
	`#range{width:84px;text-align:center;border-right:1px solid var(--line);font-variant-numeric:tabular-nums}.formula label{padding:0 4px 0 8px;color:var(--muted-fg);font-style:italic;font-size:12px}#formula{flex:1;min-width:60px;font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace}.formula input:disabled{opacity:.5}`,
	// The grid is the only part that grows and scrolls.
	`.stage{flex:1;min-height:0;position:relative;display:flex}`,
	`.grid{flex:1;min-width:0;overflow:auto;outline:none;position:relative;scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--fg) 24%,transparent) transparent;overscroll-behavior:contain}`,
	`.grid:has(>table:focus-visible){outline:2px solid var(--primary);outline-offset:-2px}.grid>table:focus{outline:none}`,
	`.selection-handle{position:absolute;z-index:4;width:44px;height:44px;touch-action:none;user-select:none}.selection-handle::after{content:"";position:absolute;left:var(--dot-x);top:var(--dot-y);transform:translate(-50%,-50%);width:12px;height:12px;border:1px solid var(--bg);border-radius:50%;background:var(--primary);pointer-events:none}.grid:has(.cell-edit) .selection-handle,.touch-selection .fill-grip{display:none}`,
	`.chart-layer{position:absolute;inset:0;pointer-events:none;z-index:4;overflow:visible}.sheet-chart{position:absolute;display:flex;flex-direction:column;gap:4px;padding:8px;border:1px solid var(--line);border-radius:8px;background:var(--surface);box-shadow:0 8px 24px color-mix(in srgb,#000 18%,transparent);pointer-events:auto;overflow:hidden}.sheet-chart>div{flex:1;min-height:0}.sheet-chart header{display:flex;align-items:center;gap:6px;min-height:28px}.sheet-chart header strong{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:28px}.sheet-chart button{min-height:28px;padding:0 8px;border:1px solid var(--line);border-radius:5px;background:var(--bg);cursor:pointer}.sheet-chart svg{display:block;width:100%;height:100%}.chart-move{cursor:grab;touch-action:none;user-select:none}.chart-move:active{cursor:grabbing}.chart-resize{position:absolute;right:0;bottom:0;width:28px;height:28px;cursor:nwse-resize;touch-action:none;background:var(--surface);border-start-start-radius:6px}.chart-resize::after{content:"";position:absolute;right:5px;bottom:5px;width:10px;height:10px;border:solid var(--muted-fg);border-width:0 2px 2px 0;border-end-end-radius:3px}`,
	`#chart-settings{width:min(360px,calc(100% - 24px));max-height:calc(100% - 24px);padding:16px;border:1px solid var(--line);border-radius:10px;background:var(--surface);color:var(--fg)}#chart-settings::backdrop{background:rgb(0 0 0 / .3)}#chart-settings form{display:grid;gap:12px}#chart-settings h2{margin:0;font-size:16px}#chart-settings label{display:grid;gap:4px;min-width:0}.chart-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}#chart-settings fieldset{margin:0;padding:0;border:0;min-width:0}#chart-settings legend{padding:0 0 4px;font-weight:600}#chart-settings :is(input:not([type=checkbox]),select,button){min-width:0;min-height:32px;padding:4px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg)}#chart-settings .chart-checks label{display:flex;align-items:center;gap:6px}#chart-settings footer{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px}#chart-settings button{cursor:pointer}#chart-settings button[type=submit]{background:var(--primary);color:var(--on-primary)}#chart-remove{margin-right:auto}#chart-range-error{margin:0;color:var(--danger)}`,
	`table{border-collapse:separate;border-spacing:0;table-layout:fixed;width:max-content}`,
	`th,td{padding:0;border-right:1px solid var(--line);border-bottom:1px solid var(--line);height:${ROW}px;overflow:hidden;position:relative}`,
	`th{font-size:11.5px;font-weight:500;color:var(--muted-fg);background:var(--muted);user-select:none;transition:background-color .1s var(--ease),color .1s var(--ease)}`,
	`thead th{height:${HEAD}px;position:sticky;top:0;z-index:6;white-space:nowrap;text-overflow:ellipsis;padding:0 6px}thead th:hover,th.index:hover{color:var(--fg)}`,
	`th.index{width:${INDEX}px;min-width:${INDEX}px;position:sticky;left:0;z-index:5;font-variant-numeric:tabular-nums;padding:0}thead th.index{z-index:8}`,
	`th.sel{color:var(--fg);background:color-mix(in srgb,var(--primary) 16%,var(--muted))}th.all{color:var(--on-primary);background:var(--primary)}`,
	`td{background-color:var(--bg);user-select:none;cursor:cell}:is(td,th).gap{border:0;background:none;cursor:default}td output{display:block;padding:0 6px;height:var(--h,${ROW - 1}px);line-height:var(--h,${ROW - 1}px);overflow:hidden;white-space:nowrap;text-overflow:ellipsis;max-width:100%}td.wrap output{white-space:pre-wrap;line-height:1.35;padding-block:2px}`,
	`td[data-column]::before{content:"";position:absolute;inset:0;pointer-events:none;border-left:var(--cell-border-left,none);border-right:var(--cell-border-right,none);border-top:var(--cell-border-top,none);border-bottom:var(--cell-border-bottom,none)}`,
	`td.cell-link output,#cell-link{color:var(--primary)}td.cell-link output{text-decoration:underline}#cell-link{display:flex;align-items:center;gap:8px;padding:3px 6px;font-size:12px;background:var(--surface)}#cell-link[hidden]{display:none}#cell-link span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#cell-link button{margin-left:auto}`,
	`td.error{color:var(--danger)}td.selected{background-image:linear-gradient(color-mix(in srgb,var(--primary) 12%,transparent),color-mix(in srgb,var(--primary) 12%,transparent))}`,
	`td.active{background-image:none;box-shadow:inset 0 0 0 2px var(--primary)}`,
	`@keyframes landed{0%,30%{box-shadow:inset 0 0 0 2px var(--primary),inset 0 0 0 99px color-mix(in srgb,var(--primary) 20%,transparent)}to{box-shadow:inset 0 0 0 2px transparent,inset 0 0 0 99px transparent}}td.landed{animation:landed 2.4s var(--ease) both}@media(prefers-reduced-motion:reduce){td.landed{animation:none;box-shadow:inset 0 0 0 99px color-mix(in srgb,var(--primary) 20%,transparent)}}`,
	`td input.cell-edit{position:absolute;inset:0;width:100%;height:100%;border:0;border-radius:0;padding:0 6px;outline:none;box-shadow:inset 0 0 0 2px var(--primary);background:var(--bg);color:var(--fg);font:inherit;z-index:10}`,
	`.resize{position:absolute;right:-1px;top:0;width:7px;height:100%;cursor:col-resize;touch-action:none;z-index:1}.resize:hover,.resize.on{background:color-mix(in srgb,var(--primary) 55%,transparent)}`,
	`.visibility-marker{vertical-align:middle;margin-inline-start:2px;padding:0 2px;border:1px solid var(--line);border-radius:3px;background:var(--surface);color:var(--fg);font-size:11px;cursor:pointer}.visibility-marker:hover{background:var(--hover)}`,
	// Notices and prompts float over the grid instead of pushing it down.
	`.overlay{position:absolute;top:8px;left:50%;transform:translateX(-50%);z-index:20;display:flex;flex-direction:column;gap:6px;align-items:center;width:max-content;max-width:calc(100% - 24px);pointer-events:none}.overlay>*{pointer-events:auto}`,
	`[role=tab]{position:relative}[role=tab][data-touched]::after{content:"";position:absolute;top:5px;right:5px;width:5px;height:5px;border-radius:50%;background:var(--primary);animation:tab-touch 1.6s var(--ease) both}@keyframes tab-touch{0%{opacity:0;transform:scale(.4)}15%{opacity:1;transform:none}70%{opacity:1}to{opacity:0}}`,
	`.filter-btn{position:absolute;right:2px;top:50%;transform:translateY(-50%);z-index:3;width:18px;height:18px;padding:0;border:1px solid var(--line);border-radius:4px;background:var(--surface);color:var(--muted-fg);font-size:10px;line-height:1;cursor:pointer}thead th:has(.filter-btn){padding-right:26px}thead .filter-btn{right:6px}.filter-btn[data-active]{background:var(--primary);color:var(--bg);border-color:var(--primary)}tr[hidden]{display:none}.filter-menu{min-width:220px}.filter-sorts,.filter-actions{display:flex;gap:6px;padding:4px}.filter-values{max-height:240px;overflow:auto;padding:4px;border-block:1px solid var(--line)}.filter-values label{display:flex;gap:8px;align-items:center;padding:2px 4px}.filter-values span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.filter-values small{color:var(--muted-fg)}`,
	`.filter-menu{width:min(300px,calc(100vw - 16px))}.filter-menu>select,.filter-menu>label:not([hidden]){display:block;width:100%;margin-block:4px}.filter-menu select,.filter-menu input[type=date]{max-width:100%;min-height:32px}`,
	`.filter-date-fields:not([hidden]){display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-block:4px}.filter-date-fields label{min-width:0}.filter-date-fields input,.filter-date-fields select{display:block;width:100%;min-width:0;min-height:32px}`,
	`.choice-btn{position:absolute;right:2px;top:50%;transform:translateY(-50%);z-index:3;width:18px;height:18px;padding:0;border:1px solid var(--line);border-radius:4px;background:var(--surface);color:var(--muted-fg);font-size:10px;line-height:1;cursor:pointer}.has-choices>output{margin-right:20px}.filter-btn+.choice-btn{right:22px}.has-choices:has(.filter-btn)>output{margin-right:40px}`,
	`td.ref-range{box-shadow:inset 0 0 0 1.5px #3478c7;background-image:linear-gradient(color-mix(in srgb,#3478c7 9%,transparent),color-mix(in srgb,#3478c7 9%,transparent))}`,
	`.fn-menu{width:280px;max-height:60vh;overflow:auto}.fn-menu input[type=search]{width:100%;margin-bottom:6px}.fn-head,.fn-item{display:flex;gap:8px;align-items:center;width:100%;padding:5px 8px;border:0;border-radius:6px;background:none;color:var(--fg);text-align:left;cursor:pointer}.fn-head span{flex:1;font-weight:600}.fn-head small,.fn-item small{color:var(--muted-fg)}.fn-item span{flex:1}.fn-head i{transition:transform .15s}.fn-group.open .fn-head i{transform:rotate(90deg)}.fn-group:not(.open) .fn-items{display:none}.fn-head:hover,.fn-item:hover{background:var(--tint,color-mix(in srgb,var(--fg) 8%,transparent))}.fn-empty{padding:8px;color:var(--muted-fg)}`,
	`.formula-help{position:fixed;z-index:30;max-width:min(360px,calc(100vw - 16px));padding:4px;font-size:12.5px;border:1px solid var(--line);border-radius:8px;background:var(--surface);box-shadow:0 6px 24px color-mix(in srgb,#000 16%,transparent)}.formula-help button{display:flex;gap:8px;width:100%;padding:4px 8px;border:0;border-radius:5px;background:none;color:var(--fg);text-align:left;cursor:pointer}.formula-help button[aria-selected=true]{background:var(--tint,color-mix(in srgb,var(--fg) 8%,transparent))}.formula-help small{color:var(--muted-fg)}.formula-help .sig{padding:4px 8px}.formula-help .sig .current{color:var(--primary);font-weight:600}td.picking{box-shadow:inset 0 0 0 2px var(--primary);background-image:repeating-linear-gradient(45deg,transparent 0 4px,color-mix(in srgb,var(--primary) 12%,transparent) 4px 8px)}`,
	`td.find-hit{background-image:linear-gradient(color-mix(in srgb,#f0bf2c 30%,transparent),color-mix(in srgb,#f0bf2c 30%,transparent))}td.find-current{background-image:linear-gradient(color-mix(in srgb,#f0bf2c 55%,transparent),color-mix(in srgb,#f0bf2c 55%,transparent))}#find-count[data-bad]{color:var(--danger,#c0262d)}#find-options[data-on]{color:var(--primary)}`,
	`.find{display:flex;gap:6px;align-items:center;padding:6px 8px;font-size:12.5px;border:1px solid var(--line);border-radius:10px;background:var(--surface);box-shadow:0 6px 24px color-mix(in srgb,#000 16%,transparent)}.find input{width:min(240px,50vw)}#find-count{min-width:60px;color:var(--muted-fg);font-variant-numeric:tabular-nums}.fill-grip{position:absolute;right:0;bottom:0;z-index:4;width:7px;height:7px;border-radius:2px;background:var(--primary);border:1px solid var(--bg);cursor:crosshair;touch-action:none;transition:transform .12s}.fill-grip:hover{transform:scale(1.35)}td.fill-preview{background-image:linear-gradient(color-mix(in srgb,var(--primary) 10%,transparent),color-mix(in srgb,var(--primary) 10%,transparent));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--primary) 55%,transparent)}`,
	`.find{flex-direction:column;align-items:stretch;max-width:100%}.find-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.find-row #find-value{flex:1 1 134px;min-width:0}.find button{min-height:24px}.find-replace{display:grid;gap:6px;border-top:1px solid var(--line);padding-top:6px}.find-replace label{display:flex;align-items:center;gap:6px}.find-replace label input{width:112px}.find-replace p{margin:0;color:var(--muted-fg)}#find-replace-status:empty{display:none}`,
	`#updates,.command{display:flex;gap:8px;align-items:center;flex-wrap:wrap;max-width:100%;padding:6px 8px 6px 12px;font-size:12.5px;border:1px solid var(--line);border-radius:10px;background:var(--surface);box-shadow:0 6px 24px color-mix(in srgb,#000 16%,transparent);animation:drop .14s var(--ease)}#updates:empty{display:none}`,
	`#updates>span{min-width:0;max-height:30vh;overflow:auto;overflow-wrap:anywhere;white-space:pre-line}`,
	`#updates button,.command button{height:26px;padding:0 10px;border:1px solid var(--line);border-radius:6px;background:var(--bg);cursor:pointer;transition:background-color .12s var(--ease),transform .12s var(--ease)}#updates button:hover,.command button:hover{background:var(--hover)}#updates button:active,.command button:active{transform:scale(.97)}`,
	`#updates button.primary,.command button.primary{background:var(--primary);border-color:transparent;color:var(--on-primary)}.command input{height:26px;width:180px;padding:0 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg)}`,
	`@keyframes drop{from{opacity:0;transform:translateY(-4px)}}`,
	// Bottom strip: sheet tabs and what the selection adds up to.
	`.strip{flex:none;display:flex;align-items:center;gap:4px;height:30px;padding:0 6px;border-top:1px solid var(--line);background:var(--surface)}`,
	`#tab-buttons{display:flex;gap:2px;min-width:0;overflow-x:auto;scrollbar-width:none}#tab-buttons::-webkit-scrollbar{display:none}`,
	`#tab-buttons button{flex:none;height:22px;max-width:180px;padding:0 10px;border:0;border-radius:5px;background:transparent;color:var(--muted-fg);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;transition:background-color .12s var(--ease),color .12s var(--ease)}#tab-buttons button:hover{background:var(--hover);color:var(--fg)}#tab-buttons button[aria-selected=true]{background:var(--bg);color:var(--fg);font-weight:600;box-shadow:inset 0 0 0 1px var(--line),inset 0 -2px 0 var(--primary)}`,
	`.stats.problem{color:var(--danger);max-width:72%;white-space:normal;line-height:1.25}.stats{margin-left:auto;flex:none;max-width:55%;padding-left:8px;font-size:11.5px;color:var(--muted-fg);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`,
	`#sheet-locale{flex:none;padding-inline:4px;font-size:11.5px;color:var(--muted-fg);white-space:nowrap}.stats:empty,#sheet-locale:empty{display:none}:is(#filter-state,#my-filter-state):not([hidden])~#sheet-locale{display:none}`,
	`#filter-state,#my-filter-state{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;min-height:22px;padding:0 8px;border:1px solid var(--line);border-radius:5px;background:var(--bg);font-size:11.5px;white-space:nowrap;cursor:pointer}#my-filter-state{border-style:dashed;border-color:var(--primary)}#filter-state[hidden],#my-filter-state[hidden]{display:none}#filter-state:hover:not(:disabled),#my-filter-state:hover{background:var(--hover)}#filter-state:disabled{cursor:default}.my-filter{display:grid;gap:8px;width:min(300px,calc(100vw - 16px));padding:12px}.my-filter label{display:grid;gap:4px}.my-filter input{min-width:0;height:32px;padding:0 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg)}.my-filter small{color:var(--muted-fg)}.my-filter .filter-actions{justify-content:flex-end;padding:0}`,
	`@media(max-width:480px){.strip:has(.stats:not(:empty),#filter-state:not([hidden]),#my-filter-state:not([hidden])){flex-wrap:wrap;height:auto}.strip:has(.stats:not(:empty),#filter-state:not([hidden]),#my-filter-state:not([hidden])) #tab-buttons{flex:1 1 0;min-width:0}.stats:not(:empty){order:1;flex:1 0 100%;max-width:none;margin:0;padding:2px 8px 6px}#filter-state:not([hidden]),#my-filter-state:not([hidden]){order:2;flex:1 0 100%;min-width:0;overflow:hidden;text-overflow:ellipsis;margin-bottom:4px}}`,
	// Menus and the shortcuts card.
	`.menu{position:fixed;z-index:40;min-width:176px;max-width:min(320px,calc(100vw - 16px));max-height:calc(100vh - 16px);overflow:auto;padding:4px;border:1px solid var(--line);border-radius:10px;background:var(--surface);box-shadow:0 10px 32px color-mix(in srgb,#000 20%,transparent);transform-origin:top left;animation:menu .12s var(--ease);scrollbar-width:thin}`,
	`@keyframes menu{from{opacity:0;transform:scale(.96)}}.menu button{display:block;width:100%;height:28px;padding:0 10px;border:0;border-radius:6px;background:transparent;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;transition:background-color .1s var(--ease)}`,
	`.menu button:hover:not(:disabled),.menu button:focus-visible{background:var(--hover);outline:none}.menu button:disabled{opacity:.4;cursor:default}.menu button.danger{color:var(--danger)}.menu hr{border:0;border-top:1px solid var(--line);margin:4px 2px}.menu [role=group]+[role=group]{border-top:1px solid var(--line);margin-top:4px;padding-top:4px}.menu-heading{padding:4px 10px;color:var(--muted-fg);font-size:12px;font-weight:600}.menu button[role=menuitem]{height:auto;min-height:28px;padding-block:4px;white-space:normal;overflow-wrap:anywhere}`,
	`.menu.menu-with-jumps{display:flex;flex-direction:column;width:320px;overflow:hidden}.menu-commands{position:relative;min-height:0;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin}.menu-jumps{order:-1;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px;flex:none;max-height:45vh;overflow:auto;padding-bottom:4px;border-bottom:1px solid var(--line)}.menu .menu-jumps button{border:1px solid var(--line);font-size:12px;text-align:center;padding-inline:4px}`,
	`td.cell-sourced output::before{content:"◇";color:var(--primary);margin-inline-end:4px}.cell-source-form{width:310px;padding:12px}.cell-source-form form,.cell-source-form label{display:grid;gap:5px}.cell-source-form form{gap:10px}.cell-source-form label{font-size:13px}.cell-source-form :is(input,select){min-width:0;width:100%;height:34px;padding:0 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg)}.cell-source-form form>div{display:flex;justify-content:flex-end;gap:6px}.cell-source-form button{width:auto;border:1px solid var(--line)}.cell-source-form button.primary{background:var(--primary);color:var(--on-primary)}.cell-source-form p{margin:0;color:var(--danger)}@media(pointer:coarse){.cell-source-form :is(input,select){min-height:44px;font-size:16px}}`,
	`.menu.keys{padding:10px 12px;font-size:12px;line-height:1.5}.keys h2{margin:0 0 6px;font-size:12px;font-weight:600}.keys dl{display:grid;grid-template-columns:auto 1fr;gap:3px 12px;margin:0}.keys dt{color:var(--muted-fg);white-space:nowrap}.keys dd{margin:0}`,
	`.color-rules{width:300px;padding:12px}.color-rules h2{margin:0 0 8px;font-size:13px;font-weight:600}.color-rules ul{display:grid;gap:4px;margin:0 0 10px;padding:0;list-style:none}.color-rules li{display:flex;gap:4px}.color-rules li button:first-child{flex:1;min-width:0}.menu.color-rules li .icon{flex:none;width:28px;padding:0;text-align:center}.menu.color-rules .filter-actions button{width:auto;border:1px solid var(--line)}.menu.color-rules .filter-actions .primary{border-color:transparent;background:var(--primary);color:var(--on-primary)}.color-rules form{display:grid;gap:8px}.color-rules label{display:grid;grid-template-columns:96px minmax(0,1fr) auto;align-items:center;gap:6px}.color-rules label[hidden]{display:none}.color-rules :is(input,select){min-width:0;height:28px;padding:0 6px;border:1px solid var(--line);border-radius:6px;background:var(--bg)}.color-rules .sample{padding:3px 8px;border-radius:4px}.color-rules .problem{margin:0;color:var(--danger)}.color-rules .problem:empty{display:none}`,
	`@media(max-width:480px),(pointer:coarse){
		.bar{display:grid;grid-template-columns:minmax(0,1fr) auto auto auto auto;gap:0 2px;height:auto;padding-block:2px}
		.bar-end{display:contents}
		.bar-end .editor-save-status{grid-row:1;grid-column:2;min-width:0;max-width:82px;white-space:normal}
		#more{grid-row:1;grid-column:3}
		.sheet-comments-button{grid-row:1;grid-column:4}
		#download{grid-row:1;grid-column:5}
		.bar-end .status{grid-column:1/-1;min-width:0;max-width:100%}
		.group+.group{margin-left:0;padding-left:0;border-left:0}
		.toolbar .group:not([data-priority="1"][data-menu-group="format"]),.bar [data-secondary]{display:none}
	}
	@media(max-width:360px){
		.bar-end .editor-save-status{grid-row:2;grid-column:1/-1;max-width:none}
	}
	@media(max-width:480px),(pointer:coarse){
		.bar button.icon,.strip button.icon,#tab-buttons button{min-width:44px;height:44px}
		.formula,.strip{height:45px}
		#filter-state,#my-filter-state{min-height:44px}
		.my-filter input{min-height:44px;font-size:16px}
		.filter-btn::after,.choice-btn::after{content:"";position:absolute;inset:-4px -3px -4px -23px}
		.filter-values label{min-height:44px}.filter-menu select,.filter-menu input[type=date],.filter-date-fields input{min-height:44px;font-size:16px}
		.find button{min-width:44px;min-height:44px}.find input{min-height:44px;font-size:16px}
		.stage:has(.find:not([hidden])){flex-direction:column}
		.stage:has(.find:not([hidden]))>.overlay{position:static;order:-1;transform:none;width:auto;max-width:none;margin:6px 8px;align-items:stretch}
		#range,#formula,td input.cell-edit{font-size:16px}
		.menu[role=menu]{max-height:min(65vh,calc(100vh - 16px))}
		.menu button,.menu button[role=menuitem],#updates button{min-height:44px}
		.format-options :is(input,select){min-height:44px;font-size:16px}
		.sheet-chart button,.sheet-chart header strong,#chart-settings :is(input:not([type=checkbox]),select,button){min-height:44px}
		.sheet-chart header strong{line-height:44px}
		.chart-resize{width:44px;height:44px}
		#chart-settings :is(input:not([type=checkbox]),select){font-size:16px}
		#chart-settings .chart-checks label{min-height:36px}
	}`,
	`.format-options{display:grid;gap:4px;padding:8px}.format-options label{display:flex;align-items:center;justify-content:space-between;gap:12px}.format-options input[type=number]{width:5em}`,
	`@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}`,
].join("");

/** Safari has no idle callback; there a short pause does. */
const whenIdle = (run: () => void) =>
	typeof requestIdleCallback === "function"
		? requestIdleCallback(run, { timeout: 500 })
		: setTimeout(run, 100);

const SHEET_CHROME_DE = {
	Sheet: "Tabelle",
	"Sheet tools": "Tabellenwerkzeuge",
	Undo: "Rückgängig",
	Redo: "Wiederholen",
	Bold: "Fett",
	Italic: "Kursiv",
	Underline: "Unterstreichen",
	Strikethrough: "Durchstreichen",
	Font: "Schriftart",
	"Default font": "Standardschrift",
	Borders: "Rahmen",
	"All borders": "Alle Rahmen",
	"Outside borders": "Außenrahmen",
	"Top border": "Rahmen oben",
	"Bottom border": "Rahmen unten",
	"Left border": "Rahmen links",
	"Right border": "Rahmen rechts",
	"No borders": "Kein Rahmen",
	"Font size": "Schriftgröße",
	"Text color": "Textfarbe",
	"Fill color": "Füllfarbe",
	Alignment: "Ausrichtung",
	Left: "Links",
	Center: "Mittig",
	Right: "Rechts",
	"Align left": "Linksbündig",
	"Align center": "Zentriert",
	"Align right": "Rechtsbündig",
	"Wrap text": "Text umbrechen",
	"Number format": "Zahlenformat",
	Automatic: "Automatisch",
	Number: "Zahl",
	Integer: "Ganzzahl",
	Currency: "Währung",
	"Pound (£)": "Pfund (£)",
	Percent: "Prozent",
	Scientific: "Wissenschaftlich",
	Date: "Datum",
	Time: "Uhrzeit",
	"Date & time": "Datum und Uhrzeit",
	"Decimal places": "Dezimalstellen",
	"Fewer decimals": "Weniger Dezimalstellen",
	"More decimals": "Mehr Dezimalstellen",
	"Sum the selection": "Auswahl summieren",
	"Insert function": "Funktion einfügen",
	"Lock reference": "Bezug fixieren",
	"Fill down": "Nach unten ausfüllen",
	"Fill right": "Nach rechts ausfüllen",
	"Sort A to Z": "Von A bis Z sortieren",
	"Sort Z to A": "Von Z bis A sortieren",
	Sort: "Sortieren",
	"Add chart": "Diagramm hinzufügen",
	Chart: "Diagramm",
	"Add pivot table": "Pivot-Tabelle hinzufügen",
	"Create pivot table": "Pivot-Tabelle erstellen",
	"View source rows": "Quellzeilen anzeigen",
	"Rows behind the count": "Zeilen hinter der Anzahl",
	"Contributing rows": "Beitragende Zeilen",
	"Previous rows": "Vorherige Zeilen",
	"Next rows": "Nächste Zeilen",
	"First row contains headers": "Erste Zeile enthält Überschriften",
	"The copy stays in this file. Check any saved filters and links before using it for a new period.":
		"Die Kopie bleibt in dieser Datei. Prüfe gespeicherte Filter und Links, bevor du sie für einen neuen Zeitraum verwendest.",
	"Formulas that show a date become fixed dates in the copy.":
		"Formeln, die ein Datum anzeigen, werden in der Kopie zu festen Datumswerten.",
	"Group rows by": "Zeilen gruppieren nach",
	"Split into columns by (optional)": "In Spalten aufteilen nach (optional)",
	"Values to summarize": "Werte zum Zusammenfassen",
	"Summarize by": "Zusammenfassen nach",
	Sum: "Summe",
	"Count non-empty cells": "Nicht leere Zellen zählen",
	Average: "Durchschnitt",
	"Create pivot": "Erstellen",
	"Add row": "Zeile hinzufügen",
	"Add column": "Spalte hinzufügen",
	"Clear formatting": "Formatierung löschen",
	"Clear cells": "Zellen leeren",
	"More actions": "Weitere Aktionen",
	"Save status": "Speicherstatus",
	"Keyboard shortcuts": "Tastenkürzel",
	Download: "Herunterladen",
	"Cell or range": "Zelle oder Bereich",
	"Formula bar": "Formelleiste",
	Open: "Öffnen",
	"Use the arrow keys to move between cells. Press Tab or Shift+Tab to leave the grid.":
		"Mit den Pfeiltasten zwischen Zellen wechseln. Mit Tab oder Umschalt+Tab die Tabelle verlassen.",
	"Sheet cells": "Tabellenzellen",
	Charts: "Diagramme",
	"Find in sheet": "In Tabelle suchen",
	"Previous match": "Vorheriger Treffer",
	"Next match": "Nächster Treffer",
	"Search options": "Suchoptionen",
	Replace: "Ersetzen",
	Close: "Schließen",
	"Replace with": "Ersetzen durch",
	Range: "Bereich",
	"This sheet": "Dieses Tabellenblatt",
	"Use A1:C10 or leave blank for this sheet. Formulas and filtered rows are skipped.":
		"A1:C10 eingeben oder für das ganze Blatt leer lassen. Formeln und ausgefilterte Zeilen werden übersprungen.",
	"Replace current": "Treffer ersetzen",
	"Replace all": "Alle ersetzen",
	Apply: "Übernehmen",
	Cancel: "Abbrechen",
	"Add sheet": "Tabellenblatt hinzufügen",
	Sheets: "Tabellenblätter",
	"Active sheet": "Aktives Tabellenblatt",
};

export async function mountSheetClient(
	root: HTMLElement,
	bridge: SheetClientBridge,
) {
	const style = document.createElement("style");
	style.textContent = css + SHEET_COMMENTS_CSS + EDITOR_SAVE_STATUS_CSS;
	document.head.append(style);
	root.classList.add("sheet-app");
	const formatButtons =
		sheetButton('data-format="bold"', "Bold", "bold") +
		sheetButton('data-format="italic"', "Italic", "italic") +
		sheetButton('data-format="underline"', "Underline", "underline") +
		sheetButton(
			'data-format="strike" data-secondary',
			"Strikethrough",
			"strike",
		);
	const colorButton = (
		id: string,
		label: string,
		name: "textColor" | "fillColor",
		value: string,
	) =>
		`<label class="icon" title="${label}">${glyph(name)}<i class="swatch" aria-hidden="true"></i><input id="${id}" aria-label="${label}" type="color" value="${value}"></label>`;
	root.innerHTML = editorChrome(
		`<h1 class="sr">Sheet</h1>
<div class="bar"><div class="toolbar" role="toolbar" aria-label="Sheet tools"><span class="group" data-priority="1" data-menu-group="edit">${iconButton('id="undo"', "Undo", "undo")}${iconButton('id="redo"', "Redo", "redo")}</span><span class="group" data-priority="1" data-menu-group="format">${formatButtons}</span><span class="group" data-priority="3" data-menu-group="format"><select id="font-family" title="Font" aria-label="Font"><option value="">Default font</option><option>Arial</option><option>Aptos</option><option>Calibri</option><option>Courier New</option><option>Georgia</option><option>Times New Roman</option><option>Verdana</option></select><select id="borders" title="Borders" aria-label="Borders"><option value="">Borders</option><option value="all">All borders</option><option value="outside">Outside borders</option><option value="top">Top border</option><option value="bottom">Bottom border</option><option value="left">Left border</option><option value="right">Right border</option><option value="none">No borders</option></select><input id="font-size" title="Font size" aria-label="Font size" type="number" min="6" max="96" value="13">${colorButton("text-color", "Text color", "textColor", "#202020")}${colorButton("fill-color", "Fill color", "fillColor", "#ffffff")}</span><span class="group" data-priority="4" data-menu-group="format"><span class="hidden-field" inert><select id="align" aria-label="Alignment"><option value="left">Left</option><option value="center">Center</option><option value="right">Right</option></select></span>${iconButton('data-align="left"', "Align left", "alignLeft")}${iconButton('data-align="center"', "Align center", "alignCenter")}${iconButton('data-align="right"', "Align right", "alignRight")}${iconButton('data-format="wrap"', "Wrap text", "wrap")}</span><span class="group" data-priority="2" data-menu-group="format"><select id="number-format" title="Number format" aria-label="Number format"><option value="automatic">Automatic</option><option value="number">Number</option><option value="integer">Integer</option><option value="currency">Currency</option><option value="currency:EUR">Euro (€)</option><option value="currency:USD">Dollar ($)</option><option value="currency:GBP">Pound (£)</option><option value="percent">Percent</option><option value="scientific">Scientific</option><option value="date">Date</option><option value="time">Time</option><option value="datetime">Date & time</option><option value="text">Text</option></select><span class="hidden-field" inert><input id="decimals" aria-label="Decimal places" type="number" min="0" max="15" value="2"></span><button type="button" id="dec-less" class="icon text" title="Fewer decimals" aria-label="Fewer decimals">.0</button><button type="button" id="dec-more" class="icon text" title="More decimals" aria-label="More decimals">.00</button></span><span class="group" data-priority="5" data-menu-group="data">${sheetButton('id="sum"', "Sum the selection", "sum")}<button type="button" id="fx" class="icon text" title="Insert function" aria-label="Insert function" aria-haspopup="dialog">ƒx</button><button type="button" id="lock-ref" class="icon text" title="Lock reference" aria-label="Lock reference">$</button>${iconButton('id="fill-down"', "Fill down", "fillDown")}${iconButton('id="fill-right"', "Fill right", "fillRight")}${iconButton('id="sort-asc"', "Sort A to Z", "sortUp")}${iconButton('id="sort-desc"', "Sort Z to A", "sortDown")}<button type="button" id="filter-toggle" class="icon text" title="Create a shared filter" aria-label="Create a shared filter" aria-pressed="false">Filter</button><button type="button" id="add-chart" class="icon text" title="Add chart" aria-label="Add chart">Chart</button><button type="button" id="add-pivot" class="icon text" title="Add pivot table" aria-label="Add pivot table">Pivot</button></span><span class="group" data-priority="6" data-menu-group="edit">${iconButton('id="add-row" data-menu-group="rows"', "Add row", "addRow")}${iconButton('id="add-column" data-menu-group="columns"', "Add column", "addColumn")}${iconButton('id="clear-format"', "Clear formatting", "eraser")}${iconButton('id="clear"', "Clear cells", "clear")}</span></div><div class="bar-end">${sheetButton('id="more" aria-haspopup="menu"', "More actions", "more")}${EDITOR_SAVE_STATUS}<div class="status" role="status" aria-live="polite" data-state="idle"><span></span></div>${sheetButton('id="help" data-secondary aria-haspopup="dialog"', "Keyboard shortcuts", "help")}${iconButton('id="download" aria-haspopup="menu"', "Download", "download")}</div></div>
<div class="formula"><input id="range" aria-label="Cell or range" value="A1"><label for="formula">fx</label><input id="formula" aria-label="Formula bar" autocomplete="off" spellcheck="false">${pivotRowsButton}</div>
<div id="pivot-range-notice" hidden><span role="status"></span><button id="extend-pivot" type="button"></button></div>
<div id="cell-link" hidden><span></span><button type="button" id="open-cell-link">Open</button></div>
<span class="sr" id="grid-keyboard-help">Use the arrow keys to move between cells. Press Tab or Shift+Tab to leave the grid.</span>
<dialog id="csv-dialog" aria-labelledby="csv-title" aria-describedby="csv-sheet csv-headers">
	<form id="csv-form" method="dialog">
		<h2 id="csv-title">Download CSV</h2>
		<p id="csv-sheet"></p>
		<p id="csv-headers"></p>
		<button type="submit" value="visible" aria-labelledby="csv-visible" aria-describedby="csv-visible-detail"><strong id="csv-visible"></strong><small id="csv-visible-detail">Excludes filtered and hidden rows.</small></button>
		<button type="submit" value="all" aria-labelledby="csv-all" aria-describedby="csv-all-detail"><strong id="csv-all"></strong><small id="csv-all-detail">Includes filtered and hidden rows.</small></button>
		<button class="csv-cancel" type="submit" value="cancel" autofocus>Cancel</button>
	</form>
</dialog>
<dialog id="duplicate-dialog" aria-labelledby="duplicate-title" aria-describedby="duplicate-scope">
	<form id="duplicate-form" class="sheet-options">
		<h2 id="duplicate-title">Duplicate sheet</h2>
		<p id="duplicate-scope">The copy stays in this file. Check any saved filters and links before using it for a new period.</p>
		<label><input id="duplicate-dates" type="checkbox"> Move dates forward by 1 week</label>
		<p id="duplicate-date-detail" hidden>Formulas that show a date become fixed dates in the copy.</p>
		<fieldset id="duplicate-columns"><legend>Clear contents in these columns</legend><div id="duplicate-column-list"></div></fieldset>
		<label><input id="duplicate-headers" type="checkbox"> Keep the first row</label>
		<footer><button type="button" id="duplicate-cancel">Cancel</button><button type="submit">Duplicate</button></footer>
	</form>
</dialog>
<dialog id="sort-dialog" aria-labelledby="sort-title" aria-describedby="sort-source">
	<form id="sort-form" class="sheet-options">
		<h2 id="sort-title"></h2>
		<p id="sort-source"></p>
		<label><input id="sort-headers" type="checkbox" autofocus> First row contains headers</label>
		<footer><button type="button" id="sort-cancel">Cancel</button><button type="submit">Sort</button></footer>
	</form>
</dialog>
<dialog id="pivot-dialog" aria-labelledby="pivot-title" aria-describedby="pivot-source">
	<form id="pivot-form" class="sheet-options">
		<h2 id="pivot-title">Create pivot table</h2>
		<p id="pivot-source"></p>
		<label><input id="pivot-headers" type="checkbox"> First row contains headers</label>
		<label>Group rows by <select id="pivot-row" required></select></label>
		<label>Split into columns by (optional) <select id="pivot-column"></select></label>
		<label>Values to summarize <select id="pivot-value" required></select></label>
		<label>Summarize by <select id="pivot-aggregate">
			<option value="sum">Sum</option>
			<option value="count">Count non-empty cells</option>
			<option value="average">Average</option>
			<option value="min">Minimum</option>
			<option value="max">Maximum</option>
		</select></label>
		<label><input id="pivot-combine-currencies" type="checkbox"> Combine currencies in totals (no conversion)</label>
		<p id="pivot-error" role="alert" hidden></p>
		<footer><button type="button" id="pivot-cancel">Cancel</button><button type="submit">Create pivot</button></footer>
	</form>
</dialog>
${chartSettingsMarkup}
<div class="stage"><div class="grid" tabindex="-1"><table role="grid" tabindex="0" aria-label="Sheet cells" aria-describedby="grid-keyboard-help" aria-multiselectable="true"><colgroup></colgroup><thead></thead><tbody></tbody></table><div class="picture-layer" style="position:absolute;inset:0;pointer-events:none;z-index:3"></div><div class="chart-layer" aria-label="Charts"></div></div><div class="overlay">
<div class="find" role="search" hidden>
	<div class="find-row"><input id="find-value" type="search" placeholder="Find in sheet" aria-label="Find in sheet" autocomplete="off"><span id="find-count" role="status" aria-live="polite"></span><button type="button" id="find-previous" aria-label="Previous match" title="Previous match (⇧↵)">↑</button><button type="button" id="find-next" aria-label="Next match" title="Next match (↵)">↓</button><button type="button" id="find-options" aria-label="Search options" title="Search options" aria-haspopup="menu">…</button><button type="button" id="find-replace-toggle" aria-controls="find-replace" aria-expanded="false">Replace</button><button type="button" id="find-close" aria-label="Close" title="Close (Esc)">✕</button></div>
	<div class="find-replace" id="find-replace" hidden>
		<div class="find-row"><label>Replace with <input id="find-replacement" autocomplete="off" spellcheck="false" maxlength="8192"></label><label>Range <input id="find-range" placeholder="This sheet" aria-describedby="find-range-help" autocomplete="off" spellcheck="false"></label></div>
		<p id="find-range-help">Use A1:C10 or leave blank for this sheet. Formulas and filtered rows are skipped.</p>
		<div class="find-row"><button type="button" id="find-replace-one">Replace current</button><button type="button" id="find-replace-all">Replace all</button><span id="find-replace-status" role="status" aria-live="polite"></span></div>
	</div>
</div><div id="updates" role="status" aria-live="polite"></div><div class="command" hidden><label id="command-label" for="command-value"></label><input id="command-value"><button type="button" id="command-apply" class="primary">Apply</button><button type="button" id="command-cancel">Cancel</button></div></div></div>
<div class="strip">${iconButton('id="add-sheet"', "Add sheet", "plus")}<div id="tab-buttons" role="tablist" aria-label="Sheets"></div><span class="hidden-field"><label>Sheet <select id="tabs" aria-label="Active sheet"></select></label></span><div class="stats"></div><button type="button" id="filter-state" hidden></button><button type="button" id="my-filter-state" hidden></button><span id="sheet-locale"></span></div>
${pivotRowsMarkup}`,
		SHEET_CHROME_DE,
	);
	const q = <T extends HTMLElement = HTMLElement>(selector: string) =>
		root.querySelector<T>(selector)!;
	const grid = q(".grid"),
		chartLayer = q(".chart-layer"),
		pictureLayer = q(".picture-layer"),
		table = q<HTMLTableElement>("table"),
		colgroup = q("colgroup"),
		thead = q("thead"),
		tbody = q("tbody"),
		toolbar = q(".toolbar"),
		formula = q<HTMLInputElement>("#formula"),
		namebox = q<HTMLInputElement>("#range"),
		tabs = q<HTMLSelectElement>("#tabs"),
		tabButtons = q("#tab-buttons"),
		status = q(".status"),
		statusText = q(".status span"),
		saveStatus = q(".editor-save-status"),
		statsBox = q(".stats"),
		updates = q("#updates");
	const toolControls = [
		...root.querySelectorAll<
			HTMLButtonElement | HTMLSelectElement | HTMLInputElement
		>(
			".toolbar button:not(#more),.toolbar input,.toolbar select,#add-sheet,#command-apply,#command-value",
		),
	];
	const formatToggles = [
			...root.querySelectorAll<HTMLButtonElement>("[data-format]"),
		],
		alignToggles = [
			...root.querySelectorAll<HTMLButtonElement>("[data-align]"),
		];
	const state = createSheetState(() => bridge.format.spreadsheetLocale?.());

	const frame = (run: () => void) =>
		typeof requestAnimationFrame === "function"
			? requestAnimationFrame(run)
			: setTimeout(run, 16);

	const { sheet, put } = createSheetDraft(state, (row, column) =>
		ensure(row, column),
	);
	const pivotRows = bindPivotRows(root, state, sheet);
	const {
		bounds,
		dimensions,
		clampSelection,
		selectAll,
		selectColumn,
		selectRow,
		measure,
		choose,
		bindNamebox,
	} = createSheetGridSelection({
		state,
		grid,
		table,
		namebox,
		sheet,
		selectionChanged,
		syncGrid,
		follow: () => follow(),
		reveal: () => reveal(),
		note: (value, error) => note(value, error),
	});
	const {
		touched,
		markTabs,
		renderTabs,
		syncChrome,
		syncFilterState,
		fitToolbar,
	} = createSheetChrome({
		state,
		q,
		sheet,
		bounds,
		frame,
		tabs,
		tabButtons,
		namebox,
		formula,
		statsBox,
		toolbar,
		formatToggles,
		alignToggles,
		format: bridge.format,
		editable: () => editable(),
	});

	const {
		rowEls,
		rowHeight,
		columnWidth,
		cellAt,
		follow,
		resetGrid,
		syncHeader,
		paintSelection,
		updateWindow,
		paintWindow,
		layoutRows,
		rowOffsets,
		reveal,
	} = createSheetGridPaint({
		state,
		grid,
		table,
		colgroup,
		thead,
		tbody,
		sheet,
		bounds,
		dimensions,
		selectAll,
		selectColumn,
		selectionChanged,
		get editable(): ReturnType<typeof createSheetSync>["editable"] {
			return editable;
		},
		get ensure(): ReturnType<typeof createSheetSync>["ensure"] {
			return ensure;
		},
		get workbook(): ReturnType<typeof createSheetSync>["workbook"] {
			return workbook;
		},
		get rangeWorkbook(): ReturnType<typeof createSheetSync>["rangeWorkbook"] {
			return rangeWorkbook;
		},
	});
	function renameColumn(column: number) {
		command(
			"Column title",
			sheet().columns[column]?.label ?? columnLabel(column),
			(value) =>
				edit(() => {
					ensure(0, column);
					const title = value.trim().slice(0, 200);
					const target = sheet().columns[column]!;
					target.label = title || columnLabel(column);
					target.gridLabel = !title;
				}),
		);
	}
	function selectionChanged(rebuildGrid = false) {
		state.tabStartColumn = undefined;
		if (rebuildGrid) syncGrid();
		else {
			paintSelection();
			syncChrome();
			pivotRows.refreshSelection();
		}
		if (!state.loaded || !bridge.reportFocus) return;
		const { id: sheetId, name: sheetName } = sheet();
		const range = namebox.value;
		const label = `${sheetName.slice(0, 117 - range.length).toWellFormed()} · ${range}`;
		bridge.reportFocus({
			anchor: `${sheetId}:${range}`,
			label,
			context: JSON.stringify({
				outputId: state.loaded.output.id,
				sheetId,
				sheetName: sheetName.slice(0, 120).toWellFormed(),
				range,
			}),
		});
	}
	const { renderCharts } = createSheetCharts({
		state,
		chartLayer,
		grid,
		table,
		q,
		sheet,
		bounds,
		rowOffsets,
		get editable(): ReturnType<typeof createSheetSync>["editable"] {
			return editable;
		},
		get note(): ReturnType<typeof createSheetSync>["note"] {
			return note;
		},
		get ensure(): ReturnType<typeof createSheetSync>["ensure"] {
			return ensure;
		},
		get workbook(): ReturnType<typeof createSheetSync>["workbook"] {
			return workbook;
		},
	});
	let pictureSlot: string | undefined;
	const pictureSources = new Map<string, string>();
	const loadingPictures = new Set<string>();
	const pictureSource = (src: string) =>
		outputAssetDigest(src) ? pictureSources.get(src) : src;

	function renderPictures() {
		const current = state.available
			? state.draft?.workbook && sheet()
			: undefined;
		const images: HTMLImageElement[] = [];
		for (const picture of current?.pictures ?? []) {
			const { src, row, column, rowOffset, columnOffset, width, height, alt } =
				picture;
			if (state.hiddenRows.has(row) || current?.hiddenColumns?.includes(column))
				continue;
			const source = pictureSource(src);
			if (!source) {
				if (pictureSlot !== undefined && !loadingPictures.has(src)) {
					loadingPictures.add(src);
					void bridge
						.call<{ dataUrl: string }>("outputs.image", {
							slot: pictureSlot,
							url: src,
						})
						.then(({ dataUrl }) => {
							if (state.destroyed) return;
							pictureSources.set(src, dataUrl);
							renderPictures();
							syncPrint();
						})
						.catch(() => undefined)
						.finally(() => loadingPictures.delete(src));
				}
				continue;
			}
			const image = document.createElement("img");
			image.src = source;
			image.alt = alt || "Spreadsheet picture";
			image.style.position = "absolute";
			image.style.left = `${columnLeft(current!, column) + columnOffset}px`;
			image.style.top = `${HEAD + (rowOffsets()[row] ?? 0) + rowOffset}px`;
			image.style.width = `${width}px`;
			image.style.height = `${height}px`;
			images.push(image);
		}
		pictureLayer.replaceChildren(...images);
	}

	let printQueued = false;
	function syncPrint() {
		// Browser print runs in the host document, outside the virtualized grid.
		// Send one snapshot per edit, never on scroll, and only once the sheet is
		// on screen: copying a large one across would hold up the first look.
		if (printQueued) return;
		printQueued = true;
		whenIdle(() => {
			printQueued = false;
			if (state.destroyed) return;
			comments.update();
			const workbook = state.available ? state.draft?.workbook : undefined;
			const active = workbook ? sheet() : undefined;
			void bridge
				.call(
					"sheet.printContent",
					active && state.loaded
						? {
								outputId: state.loaded.output.id,
								name: active.name,
								columns: active.columns,
								rows: active.rows,
								pictures: active.pictures?.flatMap((picture) => {
									const src = pictureSource(picture.src);
									return src ? [{ ...picture, src }] : [];
								}),
								colorRules: active.colorRules,
								filter: active.filter,
								hiddenRows: active.hiddenRows,
								hiddenColumns: active.hiddenColumns,
								...state.numberContext,
							}
						: null,
				)
				.catch(() => undefined);
		});
	}
	function syncPivotRange() {
		const notice = q("#pivot-range-notice");
		const pivot = sheet().pivot;
		notice.hidden = !state.available || !pivot;
		if (!pivot || notice.hidden) return;
		const s = state.draft!.workbook;
		const source = s.sheets.find(({ id }) => id === pivot.sourceSheetId);
		const omitted = omittedPivotRows(s, pivot);
		const extend = q<HTMLButtonElement>("#extend-pivot");
		const label = source
			? `${source.name} · ${pivot.sourceRange}`
			: pivot.sourceRange;
		const rows = omitted?.groups
			.map(({ first, last }) =>
				first === last ? `${first + 1}` : `${first + 1}–${last + 1}`,
			)
			.join(", ");
		const text = notice.querySelector("span")!;
		const message = omitted
			? germanCopy(
					`${label} · Rows outside the pivot range (${omitted.count}): ${rows}.`,
					`${label} · Zeilen außerhalb des Pivot-Bereichs (${omitted.count}): ${rows}.`,
				)
			: germanCopy(`Pivot source: ${label}`, `Pivot-Quelle: ${label}`);
		if (text.textContent !== message) text.textContent = message;
		extend.hidden = !omitted || !sheetSync.canEdit;
		extend.onclick = null;
		if (extend.hidden || !omitted) return;
		const { extendedRange } = omitted;
		extend.textContent = germanCopy(
			`Extend range to ${extendedRange}`,
			`Bereich auf ${extendedRange} erweitern`,
		);
		extend.onclick = () => {
			if (sheetSync.extendPivot(extendedRange))
				table.focus({ preventScroll: true });
			else
				note(
					germanCopy(
						"Could not extend this pivot range.",
						"Der Pivot-Bereich konnte nicht erweitert werden.",
					),
					true,
				);
		};
	}
	/** Redraw after the sheet itself changed. Scroll and selection stay put. */
	function syncGrid() {
		if (!state.draft) return;
		const s = sheet();
		const shared = invisibleRows(s);
		state.myRows = myFilterRows(
			s,
			state.myQueries.get(s.id) ?? "",
			state.numberContext,
			shared,
		);
		state.hiddenRows = new Set([...shared, ...state.myRows.hidden]);
		clampSelection();
		renderTabs();
		syncHeader();
		const d = dimensions();
		table.setAttribute("aria-rowcount", String(d.rows));
		const filterButton = q<HTMLButtonElement>("#filter-toggle");
		const filterLabel = sharedFilterActionLabel(!!s.filter);
		filterButton.setAttribute("aria-pressed", String(!!s.filter));
		filterButton.setAttribute("aria-label", filterLabel);
		filterButton.title = filterLabel;
		layoutRows(s, d.rows);
		updateWindow(true);
		paintSelection(true);
		syncChrome();
		pivotRows.refreshSelection();
		syncFilterState();
		historyButtons();
		controls();
		syncPivotRange();
		renderCharts();
		renderPictures();
		syncPrint();
		refreshReplace();
	}
	const comments = createSheetComments({
		state,
		bridge,
		table,
		sheet,
		bounds,
		note: (value, error) => note(value, error),
		refreshAccessStatus: (): void => sheetSync.refreshAccessStatus(),
		choose,
		reveal,
		switchTab: (id) => switchTab(id),
		commit: () => {
			commitCell();
			commitFormula();
		},
		save: () => save(true),
		repaint: paintWindow,
		reason: errorMessage,
	});
	// Read callbacks between modules when invoked, after all five are initialized.
	const context = {
		state,
		root,
		grid,
		formula,
		sheet,
		bounds,
		get editable(): ReturnType<typeof createSheetSync>["editable"] {
			return editable;
		},
		get note(): ReturnType<typeof createSheetSync>["note"] {
			return note;
		},
		get retainSoon(): ReturnType<typeof createSheetSync>["retainSoon"] {
			return retainSoon;
		},
		get syncRetainedDraft(): ReturnType<
			typeof createSheetSync
		>["syncRetainedDraft"] {
			return syncRetainedDraft;
		},
		get edit(): ReturnType<typeof createSheetSync>["edit"] {
			return edit;
		},
		put,
		cellAt,
		syncChrome,
		selectionChanged,
		choose,
		reveal,
		get popover(): ReturnType<typeof createSheetMenus>["popover"] {
			return popover;
		},
		get external(): ReturnType<typeof createSheetSync>["external"] {
			return external;
		},
		get pasteTable(): ReturnType<typeof createSheetMenus>["pasteTable"] {
			return pasteTable;
		},
		get save(): ReturnType<typeof createSheetSync>["save"] {
			return save;
		},
		get workbook(): ReturnType<typeof createSheetSync>["workbook"] {
			return workbook;
		},
		bridge,
		comments,
		q,
		table,
		toolbar,
		blankColumn,
		get ensure(): ReturnType<typeof createSheetSync>["ensure"] {
			return ensure;
		},
		rowHeight,
		columnWidth,
		selectColumn,
		selectRow,
		renameColumn,
		get commitCell(): ReturnType<
			typeof createSheetFormulaEditor
		>["commitCell"] {
			return commitCell;
		},
		get clear(): ReturnType<typeof createSheetCommands>["clear"] {
			return clear;
		},
		get openFind(): ReturnType<typeof createSheetFind>["openFind"] {
			return openFind;
		},
		get openReplace(): ReturnType<typeof createSheetFind>["openReplace"] {
			return openReplace;
		},
		get toggleFilter(): ReturnType<typeof createSheetFilters>["toggleFilter"] {
			return toggleFilter;
		},
		get openMyFilter(): ReturnType<typeof createSheetFilters>["openMyFilter"] {
			return openMyFilter;
		},
		get download(): ReturnType<typeof createSheetSync>["download"] {
			return download;
		},
		dimensions,
		rowEls,
		get switchTab(): ReturnType<typeof createSheetCommands>["switchTab"] {
			return switchTab;
		},
		style,
		namebox,
		tabs,
		tabButtons,
		status,
		statusText,
		saveStatus,
		statsBox,
		updates,
		toolControls,
		pad,
		touched,
		resetGrid: () => {
			resetGrid();
			pivotRows.close();
			syncPrint();
		},
		paintWindow: () => {
			paintWindow();
			syncPrint();
		},
		markTabs,
		renderCharts,
		syncGrid,
		measure,
		get commitFormula(): ReturnType<
			typeof createSheetFormulaEditor
		>["commitFormula"] {
			return commitFormula;
		},
		fitToolbar,
	};
	const sheetSync = createSheetSync(context, () => comments.available);
	const {
		editable,
		note,
		historyButtons,
		controls,
		retainSoon,
		syncRetainedDraft,
		ensure,
		edit,
		rangeWorkbook,
		workbook,
		external,
		save,
		download,
		connect,
		dispose,
	} = sheetSync;
	const sheetEditor = createSheetFormulaEditor(context);
	const { commitCell, commitFormula } = sheetEditor;
	const { clear, switchTab } = createSheetCommands({
		state,
		root,
		grid,
		table,
		formula,
		tabs,
		formatToggles,
		alignToggles,
		q,
		bridge,
		comments,
		sheet,
		bounds,
		dimensions,
		touched,
		put,
		cellAt,
		choose,
		reveal,
		selectAll,
		selectColumn,
		selectRow,
		syncChrome,
		syncGrid,
		sync: sheetSync,
		editor: sheetEditor,
		get structure(): ReturnType<typeof createSheetMenus>["structure"] {
			return structure;
		},
		get gridMenu(): ReturnType<typeof createSheetMenus>["gridMenu"] {
			return gridMenu;
		},
		get findBar(): ReturnType<typeof createSheetFind>["findBar"] {
			return findBar;
		},
		get showMatch(): ReturnType<typeof createSheetFind>["showMatch"] {
			return showMatch;
		},
		get openFind(): ReturnType<typeof createSheetFind>["openFind"] {
			return openFind;
		},
	});
	const { command, structure, popover, openMenu, act, gridMenu, pasteTable } =
		createSheetMenus(context);
	const { toggleFilter, openFilter, showAllRows, openMyFilter, setMine } =
		createSheetFilters(context);

	const tabId = (event: Event) =>
		(event.target as Element).closest<HTMLElement>("[data-sheet]")?.dataset
			.sheet;
	tabButtons.addEventListener("click", (event) => {
		const hidden = (event.target as Element).closest<HTMLElement>(
			"[data-show-sheet]",
		)?.dataset.showSheet;
		if (hidden) {
			structure(`show-sheet:${hidden}`);
			table.focus({ preventScroll: true });
			return;
		}
		const id = tabId(event);
		if (id) switchTab(id);
	});
	tabButtons.addEventListener("dblclick", (event) => {
		const id = tabId(event);
		if (!id) return;
		switchTab(id);
		structure("rename-sheet");
	});
	tabButtons.addEventListener("contextmenu", (event) => {
		const id = tabId(event);
		if (!id) return;
		event.preventDefault();
		switchTab(id);
		openMenu({ x: event.clientX, y: event.clientY }, "Sheet actions", [
			act("Rename", "rename-sheet"),
			act("Duplicate", "duplicate-sheet"),
			act("Move left", "move-left"),
			act("Move right", "move-right"),
			act("Hide sheet", "hide-sheet"),
			...state
				.draft!.workbook!.sheets.filter((sheet) => sheet.hidden)
				.map((sheet) => act(`Show ${sheet.name}`, `show-sheet:${sheet.id}`)),
			"-",
			act("Delete", "delete-sheet", { danger: true }),
		]);
	});
	const { findBar, showMatch, openFind, openReplace, refreshReplace } =
		createSheetFind(context);
	sheetEditor.bindFormulaBar();
	q("#filter-toggle").onclick = () => toggleFilter();
	q("#filter-state").onclick = showAllRows;
	q("#my-filter-state").onclick = () => setMine("");
	bindNamebox();
	function openLink(url: string) {
		const location = workbookLinkLocation(url);
		if (!location) {
			void bridge
				.call("app.openLink", { url, newTab: true })
				.catch(() => note("This link could not be opened.", true));
			return;
		}
		const target = location.name
			? state.draft?.workbook.sheets.find(
					(entry) => entry.name.toLowerCase() === location.name?.toLowerCase(),
				)
			: sheet();
		if (
			!target ||
			target.hidden ||
			target.hiddenColumns?.includes(location.column) ||
			invisibleRows(target).has(location.row)
		) {
			note(
				"This sheet link points to a cell that is hidden or could not be found.",
				true,
			);
			return;
		}
		switchTab(target.id);
		if (sheet().id !== target.id) return;
		choose(location.row, location.column);
		reveal();
		table.focus({ preventScroll: true });
	}
	q("#open-cell-link").onclick = () => {
		const { row, column } = state.selection.focus;
		const url = state.draft && workbookCellLink(sheet().rows[row]?.[column]);
		if (url) openLink(url);
	};
	const stopTouchPresses = bindTouchPresses(q(".bar"));
	const mouseup = bindSheetGridEvents({
		state,
		grid,
		table,
		tbody,
		editor: sheetEditor,
		choose,
		selectRow,
		selectionChanged,
		openLink,
		openFilter,
		sheet,
		editable,
		openMenu,
		follow,
		frame,
	});
	const observer =
		typeof ResizeObserver === "function"
			? new ResizeObserver(() => {
					fitToolbar();
					if (state.draft && state.available && !state.destroyed) measure();
				})
			: undefined;
	observer?.observe(grid);
	observer?.observe(toolbar);
	const slot = await connect();
	function refreshFormatting() {
		if (!state.available || state.draft?.workbook?.locale) return;
		paintWindow();
		syncChrome();
		syncPrint();
	}
	window.addEventListener("tedix/formatting", refreshFormatting);
	pictureSlot = slot;
	renderPictures();
	const places = mountPeoplePlaces({
		bridge,
		slot,
		root,
		place: () =>
			state.draft
				? {
						target: sheet().id,
						anchor: state.selection.focus.row,
						head: state.selection.focus.column,
					}
				: null,
		locate: ({ target, anchor, head }) => {
			if (!state.draft) return null;
			const view = grid.getBoundingClientRect();
			if (target === sheet().id) {
				const cell = cellAt(anchor, head);
				return cell
					? {
							box: cell.getBoundingClientRect(),
							within: {
								left: view.left + INDEX,
								top: view.top + HEAD,
								width: view.width - INDEX,
								height: view.height - HEAD,
							},
						}
					: null;
			}
			// On another tab: mark the tab.
			const tab = tabButtons.querySelector(
				`[data-sheet="${CSS.escape(target)}"]`,
			);
			return tab
				? {
						box: tab.getBoundingClientRect(),
						within: tabButtons.getBoundingClientRect(),
					}
				: null;
		},
	});
	// Someone invited to edit through a link sees no comments.
	if (!state.visitor) comments.ready();
	return {
		dispose: () => {
			window.removeEventListener("tedix/formatting", refreshFormatting);
			comments.stop();
			places.stop();
			stopTouchPresses();
			return dispose(observer, mouseup);
		},
		save: () => save(true),
	};
}
