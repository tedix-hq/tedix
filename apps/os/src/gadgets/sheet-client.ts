import type {
	OsWorkbookCellFormat,
	OsWorkbookChart,
	OsWorkbookPivot,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-content";
import { formatWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";
import {
	cellLabel,
	clampCoordinate,
	columnLabel,
	filterColumns,
	filteredRows,
	isErrorValue,
	jumpToDataEdge,
	parseRangeLabel,
	rangeLabel,
	selectedBounds,
	selectionStats,
	type Selection,
	type CopiedCells,
	type Bounds,
} from "../lib/sheet-grid";
import {
	autoSum,
	dragFill,
	fillRange,
	insertColumns,
	insertRows,
	resizeColumn,
	sortRange,
} from "../lib/workbook-structure";
import { iconButton } from "./editor-icons";
import {
	EDITOR_SAVE_STATUS,
	EDITOR_SAVE_STATUS_CSS,
} from "./editor-save-status";
import {
	OS_SHEET_MAX_COLUMNS,
	OS_SHEET_MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";
import {
	chartData,
	chartSvg,
	refreshPivotSheet,
} from "../lib/workbook-visuals";
import {
	osWorkbookPivotFields,
	workbookRangeText,
} from "@tedix/api-contract/utils/os-workbook-pivot";
import { createSheetFormulaEditor } from "./sheet-formula-editor";
import { createSheetFilters } from "./sheet-filters";
import { createSheetMenus } from "./sheet-menus";
import { createSheetFind } from "./sheet-find";
import {
	createSheetSync,
	type Content,
	type Saved,
	type SheetClientBridge,
} from "./sheet-sync";

export interface SheetState {
	loaded: Saved | undefined;
	draft: Content | undefined;
	visitor: boolean;
	busy: boolean;
	dirty: boolean;
	available: boolean;
	destroyed: boolean;
	selection: Selection;
	editing: HTMLInputElement | undefined;
	tabBounds: Bounds | undefined;
	formulaDirty: boolean;
	copied:
		| { data: CopiedCells; row: number; column: number; cut?: boolean }
		| undefined;
	lit: Map<string, Set<string>>;
	offering: boolean;
	tabsShown: string;
	headCells: HTMLTableCellElement[];
	slots: Map<number, number>;
	hiddenRows: Set<number>;
	picking:
		| {
				input: HTMLInputElement;
				start: number;
				anchor: { row: number; column: number };
				end: number;
		  }
		| undefined;
	closeMenu: (() => void) | undefined;
	findHits: Set<string>;
	findCurrent: string;
}

/** Grid metrics in CSS pixels. */
const ROW = 24,
	HEAD = 22,
	INDEX = 40,
	COLUMN = 100;
/** Sheets wider than this draw only the columns near the viewport. */
const COLUMN_WINDOW_MIN = 64,
	COLUMN_WINDOW_MARGIN = 12;
const MAX_ROWS = OS_SHEET_MAX_ROWS,
	MAX_COLUMNS = OS_SHEET_MAX_COLUMNS;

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
	`:root{--bg:var(--tedix-bg,Canvas);--fg:var(--tedix-fg,CanvasText);--line:var(--tedix-border,color-mix(in srgb,var(--fg) 14%,transparent));--surface:var(--tedix-surface,color-mix(in srgb,var(--fg) 3%,var(--bg)));--muted:var(--tedix-muted,color-mix(in srgb,var(--fg) 6%,var(--bg)));--muted-fg:var(--tedix-muted-fg,color-mix(in srgb,var(--fg) 62%,var(--bg)));--primary:var(--tedix-primary,Highlight);--on-primary:var(--tedix-on-primary,HighlightText);--danger:var(--tedix-danger,#d92d20);--success:var(--tedix-success,#16a34a);--hover:color-mix(in srgb,var(--fg) 8%,transparent);--ease:cubic-bezier(.23,1,.32,1);font:13px var(--tedix-font,system-ui,sans-serif);color:var(--fg);background:var(--bg)}`,
	`*{box-sizing:border-box}html,body{height:100%}body{margin:0;padding:0!important;overflow:hidden}[hidden]{display:none!important}`,
	`button,input,select{font:inherit;color:inherit}`,
	`.sheet-app{height:100%;display:flex;flex-direction:column;min-height:0;background:var(--bg);overflow-wrap:normal}`,
	`.sr,.hidden-field{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}`,
	`:focus-visible{outline:2px solid var(--primary);outline-offset:1px}`,
	// Toolbar: one row that scrolls sideways instead of wrapping.
	`.bar{flex:none;display:flex;align-items:center;gap:4px;height:36px;padding:0 6px;border-bottom:1px solid var(--line)}`,
	`.toolbar{flex:1;min-width:0;display:flex;flex-wrap:nowrap;align-items:center;overflow-x:auto;scrollbar-width:none}.toolbar::-webkit-scrollbar{display:none}`,
	`.group{flex:none;display:flex;align-items:center;gap:1px}.group+.group{margin-left:4px;padding-left:4px;border-left:1px solid var(--line)}`,
	`.bar-end{flex:none;display:flex;align-items:center;gap:1px}`,
	`button.icon,label.icon{flex:none;display:inline-grid;place-items:center;position:relative;min-width:28px;height:28px;padding:0 5px;border:0;border-radius:6px;background:transparent;cursor:pointer;transition:background-color .12s var(--ease),transform .12s var(--ease),opacity .12s var(--ease)}`,
	`button.icon:hover:not(:disabled),label.icon:hover{background:var(--hover)}button.icon:active:not(:disabled){transform:scale(.94)}`,
	`button.icon:disabled{opacity:.4;cursor:default}button.icon[aria-pressed=true],button.icon[aria-expanded=true]{background:color-mix(in srgb,var(--primary) 18%,transparent)}`,
	`button.icon.text{font-size:11px;font-weight:600;font-variant-numeric:tabular-nums}`,
	`label.icon input[type=color]{position:absolute;inset:0;width:100%;height:100%;opacity:0;padding:0;border:0;cursor:pointer}label.icon:has(input:disabled){opacity:.4;cursor:default}label.icon:has(input:focus-visible){outline:2px solid var(--primary);outline-offset:1px}`,
	`label.icon svg{margin-top:-3px}.swatch{position:absolute;left:7px;right:7px;bottom:4px;height:3px;border-radius:1px;background:currentColor;pointer-events:none}.swatch.none{background:transparent;box-shadow:inset 0 0 0 1px var(--line)}`,
	`.toolbar select,.toolbar input[type=number]{flex:none;height:28px;padding:0 6px;border:1px solid transparent;border-radius:6px;background:transparent;transition:background-color .12s var(--ease),border-color .12s var(--ease)}`,
	`.toolbar select:hover:not(:disabled),.toolbar input[type=number]:hover:not(:disabled){background:var(--hover)}.toolbar select:disabled,.toolbar input:disabled{opacity:.4}`,
	`#number-format{width:104px}#font-size{width:44px;text-align:center}`,
	`.status{display:flex;align-items:center;gap:6px;max-width:260px;padding:0 6px;font-size:12px;color:var(--muted-fg);white-space:nowrap;transition:opacity .15s var(--ease)}.status span{overflow:hidden;text-overflow:ellipsis}`,
	`.status[data-state=idle]{padding:0}.status[data-state=error]{max-width:440px;color:var(--danger)}`,
	// Formula row.
	`.formula{flex:none;display:flex;align-items:center;height:28px;border-bottom:1px solid var(--line)}.formula input{height:100%;border:0;border-radius:0;background:transparent;padding:0 8px;outline-offset:-2px}`,
	`#range{width:84px;text-align:center;border-right:1px solid var(--line);font-variant-numeric:tabular-nums}.formula label{padding:0 4px 0 8px;color:var(--muted-fg);font-style:italic;font-size:12px}#formula{flex:1;min-width:60px;font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace}.formula input:disabled{opacity:.5}`,
	// The grid is the only part that grows and scrolls.
	`.stage{flex:1;min-height:0;position:relative;display:flex}`,
	`.grid{flex:1;min-width:0;overflow:auto;outline:none;position:relative;scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--fg) 24%,transparent) transparent;overscroll-behavior:contain}`,
	`.chart-layer{position:absolute;inset:0;pointer-events:none;z-index:5;overflow:visible}.sheet-chart{position:absolute;display:flex;flex-direction:column;gap:4px;padding:8px;border:1px solid var(--line);border-radius:8px;background:var(--surface);box-shadow:0 8px 24px color-mix(in srgb,#000 18%,transparent);pointer-events:auto;overflow:hidden}.sheet-chart header{display:flex;align-items:center;gap:6px;min-height:24px}.sheet-chart header strong{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}.sheet-chart button,.sheet-chart select{height:24px;border:1px solid var(--line);border-radius:5px;background:var(--bg);font-size:11px}.sheet-chart button{padding:0 6px;cursor:pointer}.sheet-chart select{max-width:100px;padding:0 4px}.sheet-chart svg{display:block;width:100%;height:calc(100% - 28px);overflow:visible}.sheet-chart .chart-empty{margin:auto;color:var(--muted-fg);text-align:center;font-size:12px}`,
	`table{border-collapse:separate;border-spacing:0;table-layout:fixed;width:max-content}`,
	`th,td{padding:0;border-right:1px solid var(--line);border-bottom:1px solid var(--line);height:${ROW}px;overflow:hidden;position:relative}`,
	`th{font-size:11.5px;font-weight:500;color:var(--muted-fg);background:var(--muted);user-select:none;transition:background-color .1s var(--ease),color .1s var(--ease)}`,
	`thead th{height:${HEAD}px;position:sticky;top:0;z-index:6;white-space:nowrap;text-overflow:ellipsis;padding:0 6px}thead th:hover,th.index:hover{color:var(--fg)}`,
	`th.index{width:${INDEX}px;min-width:${INDEX}px;position:sticky;left:0;z-index:3;font-variant-numeric:tabular-nums;padding:0}thead th.index{z-index:8}`,
	`th.sel{color:var(--fg);background:color-mix(in srgb,var(--primary) 16%,var(--muted))}th.all{color:var(--on-primary);background:var(--primary)}`,
	`td{background-color:var(--bg);user-select:none;cursor:cell}:is(td,th).gap{border:0;background:none;cursor:default}td output{display:block;padding:0 6px;height:var(--h,${ROW - 1}px);line-height:var(--h,${ROW - 1}px);overflow:hidden;white-space:nowrap;text-overflow:ellipsis;max-width:100%}td.wrap output{white-space:pre-wrap;line-height:1.35;padding-block:2px}`,
	`td.error{color:var(--danger)}td.selected{background-image:linear-gradient(color-mix(in srgb,var(--primary) 12%,transparent),color-mix(in srgb,var(--primary) 12%,transparent))}`,
	`td.active{background-image:none;box-shadow:inset 0 0 0 2px var(--primary)}`,
	`@keyframes landed{0%,30%{box-shadow:inset 0 0 0 2px var(--primary),inset 0 0 0 99px color-mix(in srgb,var(--primary) 20%,transparent)}to{box-shadow:inset 0 0 0 2px transparent,inset 0 0 0 99px transparent}}td.landed{animation:landed 2.4s var(--ease) both}@media(prefers-reduced-motion:reduce){td.landed{animation:none;box-shadow:inset 0 0 0 99px color-mix(in srgb,var(--primary) 20%,transparent)}}`,
	`td input.cell-edit{position:absolute;inset:0;width:100%;height:100%;border:0;border-radius:0;padding:0 6px;outline:none;box-shadow:inset 0 0 0 2px var(--primary);background:var(--bg);color:var(--fg);font:inherit;z-index:10}`,
	`.resize{position:absolute;right:-1px;top:0;width:7px;height:100%;cursor:col-resize;z-index:1}.resize:hover,.resize.on{background:color-mix(in srgb,var(--primary) 55%,transparent)}`,
	// Notices and prompts float over the grid instead of pushing it down.
	`.overlay{position:absolute;top:8px;left:50%;transform:translateX(-50%);z-index:20;display:flex;flex-direction:column;gap:6px;align-items:center;width:max-content;max-width:calc(100% - 24px);pointer-events:none}.overlay>*{pointer-events:auto}`,
	`[role=tab]{position:relative}[role=tab][data-touched]::after{content:"";position:absolute;top:5px;right:5px;width:5px;height:5px;border-radius:50%;background:var(--primary);animation:tab-touch 1.6s var(--ease) both}@keyframes tab-touch{0%{opacity:0;transform:scale(.4)}15%{opacity:1;transform:none}70%{opacity:1}to{opacity:0}}`,
	`.filter-btn{position:absolute;right:2px;top:50%;transform:translateY(-50%);z-index:3;width:18px;height:18px;padding:0;border:1px solid var(--line);border-radius:4px;background:var(--surface);color:var(--muted);font-size:10px;line-height:1;cursor:pointer}.filter-btn[data-active]{background:var(--primary);color:var(--bg);border-color:var(--primary)}tr[hidden]{display:none}.filter-menu{min-width:220px}.filter-sorts,.filter-actions{display:flex;gap:6px;padding:4px}.filter-values{max-height:240px;overflow:auto;padding:4px;border-block:1px solid var(--line)}.filter-values label{display:flex;gap:8px;align-items:center;padding:2px 4px}.filter-values span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.filter-values small{color:var(--muted)}`,
	`td.ref-range{box-shadow:inset 0 0 0 1.5px #3478c7;background-image:linear-gradient(color-mix(in srgb,#3478c7 9%,transparent),color-mix(in srgb,#3478c7 9%,transparent))}`,
	`.fn-menu{width:280px;max-height:60vh;overflow:auto}.fn-menu input[type=search]{width:100%;margin-bottom:6px}.fn-head,.fn-item{display:flex;gap:8px;align-items:center;width:100%;padding:5px 8px;border:0;border-radius:6px;background:none;color:var(--fg);text-align:left;cursor:pointer}.fn-head span{flex:1;font-weight:600}.fn-head small,.fn-item small{color:var(--muted)}.fn-item span{flex:1}.fn-head i{transition:transform .15s}.fn-group.open .fn-head i{transform:rotate(90deg)}.fn-group:not(.open) .fn-items{display:none}.fn-head:hover,.fn-item:hover{background:var(--tint,color-mix(in srgb,var(--fg) 8%,transparent))}.fn-empty{padding:8px;color:var(--muted)}`,
	`.formula-help{position:fixed;z-index:30;max-width:min(360px,calc(100vw - 16px));padding:4px;font-size:12.5px;border:1px solid var(--line);border-radius:8px;background:var(--surface);box-shadow:0 6px 24px color-mix(in srgb,#000 16%,transparent)}.formula-help button{display:flex;gap:8px;width:100%;padding:4px 8px;border:0;border-radius:5px;background:none;color:var(--fg);text-align:left;cursor:pointer}.formula-help button[aria-selected=true]{background:var(--tint,color-mix(in srgb,var(--fg) 8%,transparent))}.formula-help small{color:var(--muted)}.formula-help .sig{padding:4px 8px}.formula-help .sig .current{color:var(--primary);font-weight:600}td.picking{box-shadow:inset 0 0 0 2px var(--primary);background-image:repeating-linear-gradient(45deg,transparent 0 4px,color-mix(in srgb,var(--primary) 12%,transparent) 4px 8px)}`,
	`td.find-hit{background-image:linear-gradient(color-mix(in srgb,#f0bf2c 30%,transparent),color-mix(in srgb,#f0bf2c 30%,transparent))}td.find-current{background-image:linear-gradient(color-mix(in srgb,#f0bf2c 55%,transparent),color-mix(in srgb,#f0bf2c 55%,transparent))}#find-count[data-bad]{color:var(--danger,#c0262d)}#find-options[data-on]{color:var(--primary)}`,
	`.find{display:flex;gap:6px;align-items:center;padding:6px 8px;font-size:12.5px;border:1px solid var(--line);border-radius:10px;background:var(--surface);box-shadow:0 6px 24px color-mix(in srgb,#000 16%,transparent)}.find input{width:min(240px,50vw)}#find-count{min-width:60px;color:var(--muted);font-variant-numeric:tabular-nums}.fill-grip{position:absolute;right:0;bottom:0;z-index:4;width:7px;height:7px;border-radius:2px;background:var(--primary);border:1px solid var(--bg);cursor:crosshair;touch-action:none;transition:transform .12s}.fill-grip:hover{transform:scale(1.35)}td.fill-preview{background-image:linear-gradient(color-mix(in srgb,var(--primary) 10%,transparent),color-mix(in srgb,var(--primary) 10%,transparent));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--primary) 55%,transparent)}`,
	`#updates,.command{display:flex;gap:8px;align-items:center;flex-wrap:wrap;max-width:100%;padding:6px 8px 6px 12px;font-size:12.5px;border:1px solid var(--line);border-radius:10px;background:var(--surface);box-shadow:0 6px 24px color-mix(in srgb,#000 16%,transparent);animation:drop .14s var(--ease)}#updates:empty{display:none}`,
	`#updates button,.command button{height:26px;padding:0 10px;border:1px solid var(--line);border-radius:6px;background:var(--bg);cursor:pointer;transition:background-color .12s var(--ease),transform .12s var(--ease)}#updates button:hover,.command button:hover{background:var(--hover)}#updates button:active,.command button:active{transform:scale(.97)}`,
	`#updates button.primary,.command button.primary{background:var(--primary);border-color:transparent;color:var(--on-primary)}.command input{height:26px;width:180px;padding:0 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg)}`,
	`@keyframes drop{from{opacity:0;transform:translateY(-4px)}}`,
	// Bottom strip: sheet tabs and what the selection adds up to.
	`.strip{flex:none;display:flex;align-items:center;gap:4px;height:30px;padding:0 6px;border-top:1px solid var(--line);background:var(--surface)}`,
	`#tab-buttons{display:flex;gap:2px;min-width:0;overflow-x:auto;scrollbar-width:none}#tab-buttons::-webkit-scrollbar{display:none}`,
	`#tab-buttons button{flex:none;height:22px;max-width:180px;padding:0 10px;border:0;border-radius:5px;background:transparent;color:var(--muted-fg);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;transition:background-color .12s var(--ease),color .12s var(--ease)}#tab-buttons button:hover{background:var(--hover);color:var(--fg)}#tab-buttons button[aria-selected=true]{background:var(--bg);color:var(--fg);font-weight:600;box-shadow:inset 0 0 0 1px var(--line),inset 0 -2px 0 var(--primary)}`,
	`.stats{margin-left:auto;flex:none;max-width:55%;padding-left:8px;font-size:11.5px;color:var(--muted-fg);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`,
	// Menus and the shortcuts card.
	`.menu{position:fixed;z-index:40;min-width:176px;max-width:min(320px,calc(100vw - 16px));max-height:calc(100vh - 16px);overflow:auto;padding:4px;border:1px solid var(--line);border-radius:10px;background:var(--surface);box-shadow:0 10px 32px color-mix(in srgb,#000 20%,transparent);transform-origin:top left;animation:menu .12s var(--ease);scrollbar-width:thin}`,
	`@keyframes menu{from{opacity:0;transform:scale(.96)}}.menu button{display:block;width:100%;height:28px;padding:0 10px;border:0;border-radius:6px;background:transparent;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;transition:background-color .1s var(--ease)}`,
	`.menu button:hover:not(:disabled),.menu button:focus-visible{background:var(--hover);outline:none}.menu button:disabled{opacity:.4;cursor:default}.menu button.danger{color:var(--danger)}.menu hr{border:0;border-top:1px solid var(--line);margin:4px 2px}`,
	`.menu.keys{padding:10px 12px;font-size:12px;line-height:1.5}.keys h2{margin:0 0 6px;font-size:12px;font-weight:600}.keys dl{display:grid;grid-template-columns:auto 1fr;gap:3px 12px;margin:0}.keys dt{color:var(--muted-fg);white-space:nowrap}.keys dd{margin:0}`,
	`@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}`,
].join("");

/** Narrowest and widest a column can be fitted to its contents. */
const FIT_MIN = 36;
const FIT_MAX = 640;

export async function mountSheetClient(
	root: HTMLElement,
	bridge: SheetClientBridge,
) {
	const style = document.createElement("style");
	style.textContent = css + EDITOR_SAVE_STATUS_CSS;
	document.head.append(style);
	root.classList.add("sheet-app");
	const formatButtons =
		sheetButton('data-format="bold"', "Bold (Ctrl/⌘ B)", "bold") +
		sheetButton('data-format="italic"', "Italic (Ctrl/⌘ I)", "italic") +
		sheetButton(
			'data-format="underline"',
			"Underline (Ctrl/⌘ U)",
			"underline",
		) +
		sheetButton('data-format="strike"', "Strikethrough", "strike");
	const colorButton = (
		id: string,
		label: string,
		name: "textColor" | "fillColor",
		value: string,
	) =>
		`<label class="icon" title="${label}">${glyph(name)}<i class="swatch" aria-hidden="true"></i><input id="${id}" aria-label="${label}" type="color" value="${value}"></label>`;
	root.innerHTML = `<h1 class="sr">Sheet</h1>
<div class="bar"><div class="toolbar" role="toolbar" aria-label="Sheet tools"><span class="group" data-priority="1">${iconButton('id="undo"', "Undo (Ctrl/⌘ Z)", "undo")}${iconButton('id="redo"', "Redo (Ctrl/⌘ Shift Z)", "redo")}</span><span class="group" data-priority="1">${formatButtons}</span><span class="group" data-priority="3"><input id="font-size" title="Font size" aria-label="Font size" type="number" min="6" max="96" value="13">${colorButton("text-color", "Text color", "textColor", "#202020")}${colorButton("fill-color", "Fill color", "fillColor", "#ffffff")}</span><span class="group" data-priority="4"><span class="hidden-field" inert><select id="align" aria-label="Alignment"><option value="left">Left</option><option value="center">Center</option><option value="right">Right</option></select></span>${iconButton('data-align="left"', "Align left", "alignLeft")}${iconButton('data-align="center"', "Align center", "alignCenter")}${iconButton('data-align="right"', "Align right", "alignRight")}${iconButton('data-format="wrap"', "Wrap text", "wrap")}</span><span class="group" data-priority="2"><select id="number-format" title="Number format" aria-label="Number format"><option value="automatic">Automatic</option><option value="number">Number</option><option value="integer">Integer</option><option value="currency">Currency</option><option value="percent">Percent</option><option value="scientific">Scientific</option><option value="date">Date</option><option value="time">Time</option><option value="datetime">Date & time</option><option value="text">Text</option></select><span class="hidden-field" inert><input id="decimals" aria-label="Decimal places" type="number" min="0" max="15" value="2"></span><button type="button" id="dec-less" class="icon text" title="Fewer decimals" aria-label="Fewer decimals">.0</button><button type="button" id="dec-more" class="icon text" title="More decimals" aria-label="More decimals">.00</button></span><span class="group" data-priority="5">${sheetButton('id="sum"', "Sum the selection", "sum")}<button type="button" id="fx" class="icon text" title="Insert function" aria-label="Insert function" aria-haspopup="dialog">ƒx</button><button type="button" id="lock-ref" class="icon text" title="Change locked parts ($A$1 → A$1 → $A1 → A1) (Ctrl/⌘ Shift L)" aria-label="Lock reference">$</button>${iconButton('id="fill-down"', "Fill down (Ctrl/⌘ D)", "fillDown")}${iconButton('id="fill-right"', "Fill right (Ctrl/⌘ R)", "fillRight")}${iconButton('id="sort-asc"', "Sort A to Z", "sortUp")}${iconButton('id="sort-desc"', "Sort Z to A", "sortDown")}<button type="button" id="filter-toggle" class="icon text" title="Filter" aria-label="Filter" aria-pressed="false">Filter</button><button type="button" id="add-chart" class="icon text" title="Add a chart for the selection" aria-label="Add chart">Chart</button><button type="button" id="add-pivot" class="icon text" title="Summarize the selection in a pivot table" aria-label="Add pivot table">Pivot</button></span><span class="group" data-priority="6">${iconButton('id="add-row"', "Add row", "addRow")}${iconButton('id="add-column"', "Add column", "addColumn")}${iconButton('id="clear-format"', "Clear formatting", "eraser")}${iconButton('id="clear"', "Clear cells", "clear")}</span><span class="group" data-priority="1">${sheetButton('id="more" aria-haspopup="menu"', "More actions", "more")}</span></div><div class="bar-end">${EDITOR_SAVE_STATUS}<div class="status" role="status" aria-live="polite" data-state="idle"><span></span></div>${sheetButton('id="help" aria-haspopup="dialog"', "Keyboard shortcuts", "help")}${iconButton('id="download" aria-haspopup="menu"', "Download", "download")}</div></div>
<div class="formula"><input id="range" aria-label="Cell or range" value="A1"><label for="formula">fx</label><input id="formula" aria-label="Formula bar" autocomplete="off" spellcheck="false"></div>
 <div class="stage"><div class="grid" tabindex="0" aria-label="Spreadsheet keyboard navigation"><table role="grid" aria-label="Sheet cells" aria-multiselectable="true"><colgroup></colgroup><thead></thead><tbody></tbody></table><div class="chart-layer" aria-label="Charts"></div></div><div class="overlay"><div class="find" role="search" hidden><input id="find-value" type="search" placeholder="Find in sheet" aria-label="Find in sheet" autocomplete="off"><span id="find-count" role="status" aria-live="polite"></span><button type="button" id="find-previous" aria-label="Previous match" title="Previous match (⇧↵)">↑</button><button type="button" id="find-next" aria-label="Next match" title="Next match (↵)">↓</button><button type="button" id="find-options" aria-label="Search options" title="Search options" aria-haspopup="menu">…</button><button type="button" id="find-close" aria-label="Close" title="Close (Esc)">✕</button></div><div id="updates" role="status" aria-live="polite"></div><div class="command" hidden><label id="command-label" for="command-value"></label><input id="command-value"><button type="button" id="command-apply" class="primary">Apply</button><button type="button" id="command-cancel">Cancel</button></div></div></div>
<div class="strip">${iconButton('id="add-sheet"', "Add sheet", "plus")}<div id="tab-buttons" role="tablist" aria-label="Sheets"></div><span class="hidden-field"><label>Sheet <select id="tabs" aria-label="Active sheet"></select></label></span><div class="stats"></div></div>`;
	const q = <T extends HTMLElement = HTMLElement>(selector: string) =>
		root.querySelector<T>(selector)!;
	const grid = q(".grid"),
		chartLayer = q(".chart-layer"),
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
			".toolbar button,.toolbar input,.toolbar select,#add-sheet,#command-apply,#command-value",
		),
	];
	const formatToggles = [
			...root.querySelectorAll<HTMLButtonElement>("[data-format]"),
		],
		alignToggles = [
			...root.querySelectorAll<HTMLButtonElement>("[data-align]"),
		];
	const state: SheetState = {
		loaded: undefined,
		draft: undefined,
		// Invited through a link to edit: that page cannot build an Excel file.
		visitor: false,
		// Only the first load and an explicit reload block the grid.
		busy: false,
		dirty: false,
		available: false,
		destroyed: false,
		selection: {
			anchor: { row: 0, column: 0 },
			focus: { row: 0, column: 0 },
		},
		editing: undefined,
		tabBounds: undefined,
		formulaDirty: false,
		copied: undefined,
		lit: new Map<string, Set<string>>(),
		offering: false,
		tabsShown: "",
		// Indexed by column; a column outside the drawn window has no entry.
		headCells: [],
		slots: new Map<number, number>(),
		hiddenRows: new Set<number>(),
		picking: undefined,
		closeMenu: undefined,
		// Cells on the sheet in view that match, and the current one, for their tint.
		findHits: new Set<string>(),
		findCurrent: "",
	};

	let dragging = false;
	let viewRows = 30;
	let viewColumns = 8;

	const sheet = () =>
		state.draft!.workbook!.sheets.find(
			(s) => s.id === state.draft!.workbook!.activeSheetId,
		) ?? state.draft!.workbook!.sheets[0]!;
	const bounds = () => state.tabBounds ?? selectedBounds(state.selection);
	const dimensions = () => ({
		rows: Math.max(viewRows, sheet().rows.length),
		columns: Math.max(viewColumns, sheet().columns.length),
	});
	const frame = (run: () => void) =>
		typeof requestAnimationFrame === "function"
			? requestAnimationFrame(run)
			: setTimeout(run, 16);

	const blankColumn = (index: number) => ({
		id: "column-" + crypto.randomUUID(),
		label: columnLabel(index),
		width: COLUMN,
	});
	function pad(target: OsWorkbookSheet, row: number, column: number) {
		while (target.columns.length <= column)
			target.columns.push(blankColumn(target.columns.length));
		while (target.rows.length <= row)
			target.rows.push(target.columns.map(() => null));
		for (const line of target.rows)
			while (line.length < target.columns.length) line.push(null);
	}

	// ---- Editing the unsaved sheet --------------------------------------------

	/** What a typed value shows as before the formulas are worked out again. */
	function literal(input: string) {
		const trimmed = input.trim();
		if (!trimmed) return null;
		const lower = trimmed.toLowerCase();
		if (lower === "true") return true;
		if (lower === "false") return false;
		const numeric = Number(trimmed);
		return Number.isFinite(numeric) ? numeric : input;
	}
	function put(
		row: number,
		column: number,
		input: string,
		format?: OsWorkbookCellFormat,
	) {
		ensure(row, column);
		const previous = sheet().rows[row]![column],
			value = input.slice(0, 8192),
			kept = format ?? previous?.format;
		sheet().rows[row]![column] = {
			input: value,
			// A typed value shows at once; a formula keeps its last result until
			// the new one arrives.
			value:
				kept?.numberFormat === "text"
					? value
					: value.startsWith("=")
						? (previous?.value ?? null)
						: literal(value),
			...(kept ? { format: kept } : {}),
		};
	}
	function clampSelection() {
		const d = dimensions();
		if (state.tabBounds)
			state.tabBounds = {
				rowStart: Math.min(state.tabBounds.rowStart, d.rows - 1),
				rowEnd: Math.min(state.tabBounds.rowEnd, d.rows - 1),
				columnStart: Math.min(state.tabBounds.columnStart, d.columns - 1),
				columnEnd: Math.min(state.tabBounds.columnEnd, d.columns - 1),
			};
		state.selection = {
			anchor: clampCoordinate(state.selection.anchor, d.rows, d.columns),
			focus: clampCoordinate(state.selection.focus, d.rows, d.columns),
		};
	}

	// ---- Grid drawing ---------------------------------------------------------
	//
	// The table keeps its header and column list between draws. Scrolling adds
	// and removes whole rows at the edges of the visible window; moving the
	// selection only switches classes on the cells already there.

	const rowEls = new Map<number, HTMLTableRowElement>();
	let offsets: number[] = [0];
	let headerShown = "";
	let windowShown = "";
	let cols: HTMLTableColElement[] = [];
	// A wide sheet draws its frozen columns plus [colFrom, colTo), the
	// columns near the viewport. `slots` maps a drawn column to its place
	// in a row; `rowSlots` counts the cells of a row, spacers included.
	let colFrom = 0;
	let colTo = 0;
	let rowSlots = 0;
	let gaps: { slot: number; width: number }[] = [];
	let shownBounds: Bounds | undefined;
	let shownWhole = "";
	let activeCell: Element | undefined;
	let scrollQueued = false;
	let statsQueued = false;
	const rowHeight = (s: OsWorkbookSheet, row: number) =>
		s.rowHeights?.[row] ?? ROW;
	// Rows the active sheet's filter hides, recomputed when the sheet changes.

	/** A row's height on screen: none while its filter hides it. */
	const shownHeight = (s: OsWorkbookSheet, row: number) =>
		state.hiddenRows.has(row) ? 0 : rowHeight(s, row);
	const columnWidth = (s: OsWorkbookSheet, column: number) =>
		s.columns[column]?.width ?? COLUMN;
	const columnLeft = (s: OsWorkbookSheet, column: number) => {
		let left = INDEX;
		for (let i = 0; i < column; i++) left += columnWidth(s, i);
		return left;
	};
	// Tabs someone else changed while this person was on another one.
	const touched = new Set<string>();

	const fillGrip = document.createElement("span");
	fillGrip.className = "fill-grip";
	fillGrip.setAttribute("aria-hidden", "true");
	fillGrip.title = "Drag to fill";
	fillGrip.onpointerdown = (event) => {
		if (!editable() || !state.draft) return;
		event.preventDefault();
		event.stopPropagation();
		const start = bounds();
		let target: { row: number; column: number } | undefined;
		const marked: Element[] = [];
		fillGrip.setPointerCapture?.(event.pointerId);
		fillGrip.onpointermove = (move) => {
			const td = document
				.elementFromPoint(move.clientX, move.clientY)
				?.closest<HTMLElement>("td[data-row]");
			if (!td) return;
			target = {
				row: Number(td.dataset.row),
				column: Number(td.dataset.column),
			};
			for (const cell of marked.splice(0)) cell.classList.remove("fill-target");
			const range = fillTarget(start, target);
			for (let row = range.rowStart; row <= range.rowEnd; row++)
				for (let col = range.columnStart; col <= range.columnEnd; col++) {
					const inside =
						row >= start.rowStart &&
						row <= start.rowEnd &&
						col >= start.columnStart &&
						col <= start.columnEnd;
					const cell = inside ? undefined : cellAt(row, col);
					if (cell) {
						cell.classList.add("fill-preview");
						marked.push(cell);
					}
				}
		};
		fillGrip.onpointerup = fillGrip.onpointercancel = (end) => {
			fillGrip.onpointermove =
				fillGrip.onpointerup =
				fillGrip.onpointercancel =
					null;
			for (const cell of marked.splice(0))
				cell.classList.remove("fill-preview");
			if (end.type !== "pointerup" || !target) return;
			const range = fillTarget(start, target);
			if (
				range.rowStart === start.rowStart &&
				range.rowEnd === start.rowEnd &&
				range.columnStart === start.columnStart &&
				range.columnEnd === start.columnEnd
			)
				return;
			state.tabBounds = undefined;
			state.selection = {
				anchor: { row: range.rowStart, column: range.columnStart },
				focus: { row: range.rowEnd, column: range.columnEnd },
			};
			rangeWorkbook((w) => dragFill(w, sheet().id, start, range));
		};
	};
	/**
	 * The range a fill-handle drag covers: the selection grown up, down, left
	 * or right, whichever way the pointer went further.
	 */
	function fillTarget(
		start: ReturnType<typeof bounds>,
		to: { row: number; column: number },
	) {
		// Whichever axis the pointer went further outside the selection on.
		const vertical =
				to.row > start.rowEnd
					? to.row - start.rowEnd
					: to.row < start.rowStart
						? start.rowStart - to.row
						: 0,
			horizontal =
				to.column > start.columnEnd
					? to.column - start.columnEnd
					: to.column < start.columnStart
						? start.columnStart - to.column
						: 0;
		if (!vertical && !horizontal) return start;
		return vertical >= horizontal
			? {
					...start,
					rowStart: Math.min(start.rowStart, to.row),
					rowEnd: Math.max(start.rowEnd, to.row),
				}
			: {
					...start,
					columnStart: Math.min(start.columnStart, to.column),
					columnEnd: Math.max(start.columnEnd, to.column),
				};
	}
	/**
	 * Fit columns to what their cells show, each in its own font: the column
	 * double-clicked, or every selected whole column when it is one of them.
	 * The heading does not count; a filter heading leaves room for its button.
	 */
	function fitColumn(col: number) {
		if (!editable() || !state.draft) return;
		const s = sheet(),
			b = bounds(),
			whole = b.rowStart === 0 && b.rowEnd >= dimensions().rows - 1;
		const columns =
			whole && col >= b.columnStart && col <= b.columnEnd
				? Array.from(
						{ length: b.columnEnd - b.columnStart + 1 },
						(_, i) => b.columnStart + i,
					)
				: [col];
		let probe: CanvasRenderingContext2D | null = null;
		try {
			probe = document.createElement("canvas").getContext("2d");
		} catch {
			// No canvas: estimate from the number of characters.
		}
		const family = getComputedStyle(grid).fontFamily || "sans-serif";
		const measure = (text: string, font: string, size: number) => {
			if (!probe) return text.length * size * 0.55;
			probe.font = `${font} ${size}px ${family}`;
			return probe.measureText(text).width;
		};
		const sizes = columns.map((column) => {
			let widest = 0;
			for (const [row, line] of s.rows.entries()) {
				const cell = line?.[column];
				if (!cell) continue;
				const shown = formatWorkbookNumber(cell, state.draft!.workbook);
				if (!shown) continue;
				const f = cell.format;
				const weight = f?.bold ? 700 : isErrorValue(cell.value) ? 550 : 400;
				const font = `${f?.italic ? "italic " : ""}${weight}`;
				const lines = f?.wrap ? shown.split("\n") : [shown];
				for (const text of lines)
					widest = Math.max(widest, measure(text, font, f?.fontSize ?? 13));
			}
			if (!widest) return { column, width: COLUMN };
			const room =
				s.filter && filterColumns(s, s.filter).includes(column) ? 22 : 0;
			const width = Math.ceil(
				Math.max(FIT_MIN, Math.min(FIT_MAX, widest + 10 + 8 + room)),
			);
			return { column, width };
		});
		if (sizes.every(({ column, width }) => width === columnWidth(s, column)))
			return;
		workbook((w) => {
			ensure(0, Math.max(...columns));
			return sizes.reduce(
				(next, { column, width }) =>
					resizeColumn(next, sheet().id, column, width),
				w,
			);
		});
	}
	const cellAt = (row: number, column: number) => {
		const slot = state.slots.get(column);
		return slot === undefined ? undefined : rowEls.get(row)?.children[slot];
	};
	/**
	 * The columns to draw besides the frozen ones. A sheet of up to
	 * COLUMN_WINDOW_MIN columns draws them all. A wider one draws those in
	 * view plus a margin, and keeps that window until the view leaves it.
	 */
	function columnWindow(s: OsWorkbookSheet, columns: number): [number, number] {
		const frozen = Math.min(s.frozenColumns, columns);
		if (columns <= COLUMN_WINDOW_MIN) return [frozen, columns];
		if (state.editing && colTo > colFrom)
			return [colFrom, Math.min(colTo, columns)];
		const left = grid.scrollLeft,
			right = left + (grid.clientWidth || 700);
		let x = INDEX,
			first = columns - 1,
			last = columns - 1,
			found = false;
		for (let col = 0; col < columns; col++) {
			const width = columnWidth(s, col);
			if (!found && x + width > left) {
				first = col;
				found = true;
			}
			if (x >= right) {
				last = col;
				break;
			}
			x += width;
		}
		first = Math.max(frozen, first);
		last = Math.max(first, last);
		if (colTo > colFrom && first >= colFrom && last < colTo && colTo <= columns)
			return [colFrom, colTo];
		return [
			Math.max(frozen, first - COLUMN_WINDOW_MARGIN),
			Math.min(columns, last + 1 + COLUMN_WINDOW_MARGIN),
		];
	}
	/** After a scroll: redraw the columns if the view left them, then the rows. */
	function follow() {
		if (!state.draft) return;
		const [from, to] = columnWindow(sheet(), dimensions().columns);
		if (from === colFrom && to === colTo) return updateWindow();
		syncHeader();
		updateWindow(true);
		paintSelection(true);
	}
	function resetGrid() {
		colgroup.replaceChildren();
		thead.replaceChildren();
		tbody.replaceChildren();
		rowEls.clear();
		headerShown = windowShown = shownWhole = "";
		shownBounds = activeCell = undefined;
		state.headCells = [];
		cols = [];
		state.slots = new Map();
		gaps = [];
		rowSlots = 0;
	}
	function selectAll() {
		const d = dimensions();
		state.tabBounds = undefined;
		state.selection = {
			anchor: { row: 0, column: 0 },
			focus: { row: d.rows - 1, column: d.columns - 1 },
		};
		selectionChanged();
	}
	function selectColumn(column: number, extend = false) {
		state.tabBounds = undefined;
		state.selection = {
			anchor: extend ? state.selection.anchor : { row: 0, column },
			focus: { row: dimensions().rows - 1, column },
		};
		selectionChanged();
	}
	function selectRow(row: number, extend = false) {
		state.tabBounds = undefined;
		state.selection = {
			anchor: extend ? state.selection.anchor : { row, column: 0 },
			focus: { row, column: dimensions().columns - 1 },
		};
		selectionChanged();
	}
	function renameColumn(column: number) {
		command(
			"Column title",
			sheet().columns[column]?.label ?? columnLabel(column),
			(value) =>
				edit(() => {
					ensure(0, column);
					sheet().columns[column]!.label =
						value.trim().slice(0, 200) || columnLabel(column);
				}),
		);
	}
	/** Rebuild the header and column list, only when their shape changed. */
	function syncHeader() {
		const s = sheet(),
			d = dimensions();
		const [from, to] = columnWindow(s, d.columns);
		const shape = JSON.stringify([
			s.id,
			d.columns,
			s.frozenRows,
			s.frozenColumns,
			from,
			to,
			s.columns.map((item) => [item.label, item.width]),
		]);
		if (shape === headerShown) return;
		// Cells carry their frozen position, so a new shape starts the rows afresh.
		resetGrid();
		headerShown = shape;
		table.setAttribute("aria-colcount", String(d.columns));
		const first = document.createElement("col");
		first.style.width = INDEX + "px";
		colgroup.append(first);
		const tr = document.createElement("tr"),
			corner = document.createElement("th");
		corner.className = "index";
		corner.title = "Select everything";
		corner.onclick = () => {
			selectAll();
			grid.focus();
		};
		tr.append(corner);
		colFrom = from;
		colTo = to;
		const frozen = Math.min(s.frozenColumns, d.columns);
		/** One empty column as wide as the undrawn columns it stands for. */
		const gap = (start: number, end: number) => {
			let width = 0;
			for (let col = start; col < end; col++) width += columnWidth(s, col);
			if (width <= 0) return;
			const item = document.createElement("col");
			item.style.width = width + "px";
			colgroup.append(item);
			const th = document.createElement("th");
			th.className = "gap";
			th.setAttribute("aria-hidden", "true");
			tr.append(th);
			gaps.push({ slot: tr.children.length - 1, width });
		};
		for (let col = 0; col < d.columns; col++) {
			if (col === frozen) gap(frozen, from);
			if (col >= frozen && col < from) continue;
			if (col >= to) break;
			state.slots.set(col, tr.children.length);
			const item = document.createElement("col");
			item.style.width = columnWidth(s, col) + "px";
			colgroup.append(item);
			cols.push(item);
			const th = document.createElement("th");
			// "A" alone when the column has no name of its own; "A · Amount" otherwise.
			const letter = columnLabel(col);
			const name = s.columns[col]?.label ?? letter;
			th.textContent = name === letter ? letter : letter + " · " + name;
			th.scope = "col";
			if (col < s.frozenColumns) {
				th.style.left = columnLeft(s, col) + "px";
				th.style.zIndex = "7";
			}
			th.title = "Select column";
			th.onclick = (event) => {
				selectColumn(col, event.shiftKey);
				grid.focus();
			};
			const handle = document.createElement("span");
			handle.className = "resize";
			handle.setAttribute("aria-label", "Resize column " + letter);
			handle.onclick = (event) => event.stopPropagation();
			handle.ondblclick = (event) => {
				event.stopPropagation();
				fitColumn(col);
			};
			handle.onpointerdown = (event) => {
				if (!editable()) return;
				event.stopPropagation();
				event.preventDefault();
				const x = event.clientX,
					width = columnWidth(s, col),
					size = (to: PointerEvent) =>
						Math.round(Math.max(36, Math.min(640, width + to.clientX - x)));
				handle.setPointerCapture?.(event.pointerId);
				handle.classList.add("on");
				// The column follows the pointer; the sheet changes once, on release.
				handle.onpointermove = (move) => {
					item.style.width = size(move) + "px";
				};
				handle.onpointerup = handle.onpointercancel = (finish) => {
					handle.onpointermove =
						handle.onpointerup =
						handle.onpointercancel =
							null;
					handle.classList.remove("on");
					const next = finish.type === "pointerup" ? size(finish) : width;
					if (next === width) item.style.width = width + "px";
					else
						workbook((w) => {
							ensure(0, col);
							return resizeColumn(w, sheet().id, col, next);
						});
				};
			};
			th.append(handle);
			tr.append(th);
			state.headCells[col] = th;
		}
		gap(Math.max(to, frozen), d.columns);
		rowSlots = tr.children.length - 1;
		thead.append(tr);
	}
	function makeRow(row: number) {
		const tr = document.createElement("tr");
		tr.setAttribute("aria-rowindex", String(row + 1));
		const index = document.createElement("th");
		index.className = "index";
		index.scope = "row";
		index.dataset.head = String(row);
		index.textContent = String(row + 1);
		tr.append(index);
		const cells: HTMLTableCellElement[] = [];
		for (const [col, slot] of state.slots) {
			const td = document.createElement("td");
			cells[slot] = td;
			td.dataset.row = String(row);
			td.dataset.column = String(col);
			td.setAttribute("role", "gridcell");
			td.setAttribute("aria-label", cellLabel({ row, column: col }));
			td.setAttribute("aria-selected", "false");
			td.append(document.createElement("output"));
		}
		for (const { slot } of gaps) {
			const td = document.createElement("td");
			td.className = "gap";
			td.setAttribute("aria-hidden", "true");
			cells[slot] = td;
		}
		for (let slot = 1; slot <= rowSlots; slot++) tr.append(cells[slot]!);
		return tr;
	}
	/** Bring one row's values, formats and frozen position up to date. */
	function paintRow(tr: HTMLTableRowElement, row: number) {
		const s = sheet(),
			line = s.rows[row],
			height = shownHeight(s, row),
			top = row < s.frozenRows ? HEAD + offsets[row]! : -1;
		tr.hidden = height === 0;
		if (tr.style.height !== height + "px") {
			tr.style.height = height + "px";
			tr.style.setProperty("--h", height - 1 + "px");
		}
		const here = state.lit.get(s.id);
		const index = tr.firstElementChild as HTMLElement;
		index.style.top = top < 0 ? "" : top + "px";
		index.style.zIndex = top < 0 ? "" : "5";
		for (const [col, slot] of state.slots) {
			const td = tr.children[slot] as HTMLTableCellElement,
				output = td.firstElementChild as HTMLElement,
				cell = line?.[col] ?? null,
				f = cell?.format,
				shown = formatWorkbookNumber(cell, state.draft!.workbook),
				left = col < s.frozenColumns ? columnLeft(s, col) : -1;
			if (output.textContent !== shown) output.textContent = shown;
			// Numbers line up on the right unless the cell says otherwise.
			const align =
				f?.horizontalAlign ?? (typeof cell?.value === "number" ? "right" : "");
			const look =
				(f?.bold ? "font-weight:bold;" : "") +
				(f?.italic ? "font-style:italic;" : "") +
				(f?.underline || f?.strike
					? `text-decoration:${f.underline ? "underline " : ""}${f.strike ? "line-through" : ""};`
					: "") +
				(f?.fontSize ? `font-size:${f.fontSize}px;` : "") +
				(align ? `text-align:${align};` : "") +
				(top >= 0 || left >= 0
					? `position:sticky;${top >= 0 ? `top:${top}px;` : ""}${left >= 0 ? `left:${left}px;` : ""}z-index:${top >= 0 && left >= 0 ? 4 : 2};`
					: "");
			const key =
				look + "|" + (f?.textColor ?? "") + "|" + (f?.fillColor ?? "");
			if (td.dataset.look !== key) {
				td.dataset.look = key;
				td.style.cssText = look;
				if (f?.textColor) td.style.color = f.textColor;
				if (f?.fillColor) td.style.backgroundColor = f.fillColor;
			}
			td.classList.toggle("wrap", !!f?.wrap);
			td.classList.toggle("error", isErrorValue(cell?.value));
			td.classList.toggle("find-hit", state.findHits.has(row + ":" + col));
			td.classList.toggle(
				"find-current",
				state.findCurrent === row + ":" + col,
			);
			if (here || td.classList.contains("landed"))
				td.classList.toggle("landed", !!here?.has(row + ":" + col));
			// The filter header carries a button per column for its filter menu.
			const header =
				s.filter?.row === row && filterColumns(s, s.filter).includes(col);
			let button = td.querySelector<HTMLButtonElement>(":scope > .filter-btn");
			if (header && !button) {
				button = document.createElement("button");
				button.type = "button";
				button.className = "filter-btn";
				button.textContent = "▾";
				button.onmousedown = (event) => event.stopPropagation();
				td.append(button);
			} else if (!header && button) button.remove();
			if (button) {
				const active = !!s.filter?.criteria[String(col)]?.length;
				button.dataset.column = String(col);
				button.toggleAttribute("data-active", active);
				button.setAttribute(
					"aria-label",
					`${active ? "Change filter on column" : "Filter column"} ${columnLabel(col)}`,
				);
			}
		}
	}
	function markRow(
		tr: HTMLTableRowElement,
		row: number,
		b: Bounds,
		from: number,
		to: number,
		whole: boolean,
	) {
		const inRow = row >= b.rowStart && row <= b.rowEnd,
			head = tr.firstElementChild!;
		head.classList.toggle("sel", inRow);
		head.classList.toggle("all", inRow && whole);
		for (const [col, slot] of state.slots) {
			if (col < from || col > to) continue;
			const td = tr.children[slot]!;
			const selected = inRow && col >= b.columnStart && col <= b.columnEnd;
			if (td.classList.contains("selected") !== selected) {
				td.classList.toggle("selected", selected);
				td.setAttribute("aria-selected", String(selected));
			}
		}
	}
	/** Show the selection by switching classes; nothing is rebuilt. */
	function paintSelection(everything = false) {
		if (!state.draft) return;
		const b = bounds(),
			d = dimensions(),
			wholeRows = b.columnStart === 0 && b.columnEnd >= d.columns - 1,
			wholeColumns = b.rowStart === 0 && b.rowEnd >= d.rows - 1,
			whole = `${wholeRows}${wholeColumns}`,
			old = everything || whole !== shownWhole ? undefined : shownBounds;
		const rowFrom = old ? Math.min(old.rowStart, b.rowStart) : 0,
			rowTo = old ? Math.max(old.rowEnd, b.rowEnd) : d.rows,
			from = old ? Math.min(old.columnStart, b.columnStart) : 0,
			to = old ? Math.max(old.columnEnd, b.columnEnd) : d.columns - 1;
		for (const [row, tr] of rowEls)
			if (row >= rowFrom && row <= rowTo)
				markRow(tr, row, b, from, to, wholeRows);
		for (let col = from; col <= to; col++) {
			const th = state.headCells[col];
			if (!th) continue;
			const inColumn = col >= b.columnStart && col <= b.columnEnd;
			th.classList.toggle("sel", inColumn);
			th.classList.toggle("all", inColumn && wholeColumns);
		}
		const next = cellAt(
			state.selection.focus.row,
			state.selection.focus.column,
		);
		if (next !== activeCell) {
			activeCell?.classList.remove("active");
			activeCell = next;
		}
		next?.classList.add("active");
		// The fill handle sits on the selection's bottom-right cell.
		const corner =
			editable() && !state.editing ? cellAt(b.rowEnd, b.columnEnd) : undefined;
		if (corner) {
			if (fillGrip.parentElement !== corner) corner.append(fillGrip);
		} else fillGrip.remove();
		shownBounds = { ...b };
		shownWhole = whole;
	}
	/**
	 * Keep exactly the rows near the viewport in the table. Rows already there
	 * are reused; `repaint` also refreshes what they show.
	 */
	function updateWindow(repaint = false) {
		if (!state.draft) return;
		const s = sheet(),
			d = dimensions();
		const view = grid.clientHeight || 420,
			scroll = Math.max(0, grid.scrollTop - HEAD);
		let low = 0,
			high = d.rows - 1;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (offsets[middle + 1]! < scroll) low = middle + 1;
			else high = middle;
		}
		const start = Math.max(Math.min(s.frozenRows, d.rows), low - 4);
		let end = start;
		while (end < d.rows && offsets[end]! < scroll + view + 120) end++;
		end = Math.min(d.rows, Math.max(end, start + 20));
		const pinned = state.editing ? state.selection.focus.row : -1,
			shape = `${start}:${end}:${pinned}:${d.rows}:${d.columns}`;
		if (shape === windowShown && !repaint) return;
		const fresh = shape !== windowShown;
		windowShown = shape;
		if (fresh) {
			const wanted: number[] = [];
			for (let row = 0; row < Math.min(s.frozenRows, d.rows); row++)
				wanted.push(row);
			for (let row = start; row < end; row++) wanted.push(row);
			// The row being typed in stays, however far the view scrolls.
			if (pinned >= 0 && !wanted.includes(pinned)) {
				wanted.push(pinned);
				wanted.sort((a, b) => a - b);
			}
			const keep = new Set(wanted);
			for (const [row, tr] of rowEls)
				if (!keep.has(row)) {
					tr.remove();
					rowEls.delete(row);
				}
			tbody
				.querySelectorAll("tr[aria-hidden]")
				.forEach((spacer) => spacer.remove());
			const b = bounds(),
				whole = b.columnStart === 0 && b.columnEnd >= d.columns - 1;
			let cursor = tbody.firstChild,
				last = -1;
			const gap = (height: number, before: ChildNode | null) => {
				if (height <= 0) return;
				const row = document.createElement("tr"),
					td = document.createElement("td");
				td.colSpan = rowSlots + 1;
				td.style.height = height + "px";
				td.style.border = "0";
				row.setAttribute("aria-hidden", "true");
				row.append(td);
				tbody.insertBefore(row, before);
			};
			for (const row of wanted) {
				let tr = rowEls.get(row);
				const made = !tr;
				if (!tr) {
					tr = makeRow(row);
					rowEls.set(row, tr);
				}
				if (tr === cursor) cursor = cursor.nextSibling;
				else tbody.insertBefore(tr, cursor);
				gap(offsets[row]! - offsets[last + 1]!, tr);
				if (made) {
					if (!repaint) paintRow(tr, row);
					markRow(tr, row, b, 0, d.columns - 1, whole);
				}
				last = row;
			}
			gap(offsets[d.rows]! - offsets[last + 1]!, null);
			const active = cellAt(
				state.selection.focus.row,
				state.selection.focus.column,
			);
			if (active !== activeCell) {
				activeCell?.classList.remove("active");
				activeCell = active;
				active?.classList.add("active");
			}
		}
		if (repaint) for (const [row, tr] of rowEls) paintRow(tr, row);
	}
	const paintWindow = () => updateWindow(true);
	/** Mark the tabs someone else changed that this person has not looked at. */
	function markTabs() {
		touched.delete(sheet().id);
		for (const button of tabButtons.querySelectorAll<HTMLElement>(
			"[data-sheet]",
		)) {
			const changed = touched.has(button.dataset.sheet!);
			button.toggleAttribute("data-touched", changed);
		}
	}
	function renderTabs() {
		const list = state.draft!.workbook!.sheets,
			active = sheet().id,
			shape = JSON.stringify([
				active,
				list.map((item) => [item.id, item.name]),
			]);
		if (shape === state.tabsShown) return;
		state.tabsShown = shape;
		tabs.replaceChildren();
		tabButtons.replaceChildren();
		for (const item of list) {
			const option = document.createElement("option");
			option.value = item.id;
			option.textContent = item.name;
			option.selected = item.id === active;
			tabs.append(option);
			const button = document.createElement("button");
			button.type = "button";
			button.textContent = item.name;
			button.title = item.name;
			button.dataset.sheet = item.id;
			button.setAttribute("role", "tab");
			button.setAttribute("aria-selected", String(option.selected));
			tabButtons.append(button);
		}
		markTabs();
	}
	/** Everything outside the grid that follows the selection. */
	function syncChrome() {
		if (!state.draft) return;
		const s = sheet();
		namebox.value = state.tabBounds
			? rangeLabel({
					anchor: {
						row: state.tabBounds.rowStart,
						column: state.tabBounds.columnStart,
					},
					focus: {
						row: state.tabBounds.rowEnd,
						column: state.tabBounds.columnEnd,
					},
				})
			: rangeLabel(state.selection);
		const cell =
			s.rows[state.selection.focus.row]?.[state.selection.focus.column];
		if (!state.formulaDirty && !state.editing)
			formula.value = cell?.input ?? "";
		const format = cell?.format ?? {};
		for (const button of formatToggles)
			button.setAttribute(
				"aria-pressed",
				String(!!format[button.dataset.format as "bold"]),
			);
		q<HTMLSelectElement>("#number-format").value =
			format.numberFormat ?? "automatic";
		q<HTMLInputElement>("#font-size").value = String(format.fontSize ?? 13);
		q<HTMLSelectElement>("#align").value = format.horizontalAlign ?? "left";
		for (const button of alignToggles)
			button.setAttribute(
				"aria-pressed",
				String(button.dataset.align === (format.horizontalAlign ?? "left")),
			);
		q<HTMLInputElement>("#decimals").value = String(format.decimals ?? 2);
		// Each colour button underlines itself with the cell's current colour.
		for (const [id, color] of [
			["#text-color", format.textColor],
			["#fill-color", format.fillColor],
		] as const) {
			const swatch = q(id).previousElementSibling as HTMLElement;
			swatch.style.background = color ?? "";
			swatch.classList.toggle("none", id === "#fill-color" && !color);
		}
		if (statsQueued) return;
		statsQueued = true;
		frame(() => {
			statsQueued = false;
			if (!state.draft || state.destroyed) return;
			const b = bounds();
			if (b.rowStart === b.rowEnd && b.columnStart === b.columnEnd) {
				statsBox.textContent = "";
				return;
			}
			const stats = selectionStats(sheet(), b),
				show = (value: number | null) =>
					bridge.format.number(value, { maximumFractionDigits: 2 });
			statsBox.textContent = stats.numbers
				? `Sum ${show(stats.sum)} · Average ${show(stats.average)} · Count ${bridge.format.count(stats.count)}`
				: stats.count
					? `Count ${bridge.format.count(stats.count)}`
					: "";
		});
	}
	function selectionChanged(rebuildGrid = false) {
		if (rebuildGrid) syncGrid();
		else {
			paintSelection();
			syncChrome();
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
	function renderCharts() {
		chartLayer.replaceChildren();
		if (!state.draft) return;
		const current = sheet();
		for (const chart of current.charts ?? []) {
			const card = document.createElement("section");
			card.className = "sheet-chart";
			card.dataset.chart = chart.id;
			card.style.left = `${chart.x}px`;
			card.style.top = `${chart.y}px`;
			card.style.width = `${chart.width}px`;
			card.style.height = `${chart.height}px`;
			card.setAttribute("aria-label", chart.title || "Spreadsheet chart");
			for (const event of ["mousedown", "click", "dblclick", "contextmenu"])
				card.addEventListener(event, (e) => e.stopPropagation());

			const header = document.createElement("header");
			const title = document.createElement("strong");
			title.textContent = chart.title || chart.range;
			header.append(title);
			const type = document.createElement("select");
			type.setAttribute("aria-label", "Chart type");
			for (const [value, label] of [
				["line", "Line"],
				["area", "Area"],
				["pie", "Pie"],
				["stackedBar", "Stacked bar"],
			] as const) {
				const option = document.createElement("option");
				option.value = value;
				option.textContent = label;
				option.selected = value === chart.type;
				type.append(option);
			}
			type.onchange = () =>
				workbook((value) => ({
					...value,
					sheets: value.sheets.map((item) =>
						item.id === current.id
							? {
									...item,
									charts: (item.charts ?? []).map((saved) =>
										saved.id === chart.id
											? {
													...saved,
													type: type.value as OsWorkbookChart["type"],
												}
											: saved,
									),
								}
							: item,
					),
				}));
			const remove = document.createElement("button");
			remove.type = "button";
			remove.textContent = "Remove";
			remove.setAttribute("aria-label", "Remove chart");
			remove.onclick = () =>
				workbook((value) => ({
					...value,
					sheets: value.sheets.map((item) =>
						item.id === current.id
							? {
									...item,
									charts: (item.charts ?? []).filter(
										(saved) => saved.id !== chart.id,
									),
								}
							: item,
					),
				}));
			header.append(type, remove);
			const graphic = document.createElement("div");
			graphic.innerHTML = chartSvg(chart, chartData(current, chart));
			card.append(header, graphic);
			chartLayer.append(card);
		}
	}
	/** Redraw after the sheet itself changed. Scroll and selection stay put. */
	function syncGrid() {
		if (!state.draft) return;
		clampSelection();
		renderTabs();
		syncHeader();
		const s = sheet(),
			d = dimensions();
		table.setAttribute("aria-rowcount", String(d.rows));
		state.hiddenRows = filteredRows(s);
		q("#filter-toggle").setAttribute("aria-pressed", String(!!s.filter));
		offsets = [0];
		for (let row = 0; row < d.rows; row++)
			offsets.push(offsets[row]! + shownHeight(s, row));
		updateWindow(true);
		paintSelection(true);
		syncChrome();
		historyButtons();
		controls();
		renderCharts();
	}
	/** Let the grid cover the pane, and grow it when the pane does. */
	function measure() {
		const rows = Math.min(MAX_ROWS, Math.ceil(grid.clientHeight / ROW) + 2),
			columns = Math.min(MAX_COLUMNS, Math.ceil(grid.clientWidth / COLUMN) + 1);
		if (!state.editing && (rows > viewRows || columns > viewColumns)) {
			viewRows = Math.max(viewRows, rows);
			viewColumns = Math.max(viewColumns, columns);
			syncGrid();
		} else follow();
	}
	function choose(row: number, column: number, extend = false) {
		state.tabBounds = undefined;
		// Rows the filter hides are stepped over, in the direction of travel.
		if (state.hiddenRows.has(row)) {
			const step = row >= state.selection.focus.row ? 1 : -1;
			let next = row;
			while (state.hiddenRows.has(next)) next += step;
			row = next < 0 ? state.selection.focus.row : next;
		}
		// Walking past the last row or column opens more of the sheet.
		const d = state.draft ? dimensions() : undefined,
			grow =
				!!d &&
				((row >= d.rows && row < MAX_ROWS) ||
					(column >= d.columns && column < MAX_COLUMNS));
		if (grow) {
			viewRows = Math.max(viewRows, Math.min(MAX_ROWS, row + 1));
			viewColumns = Math.max(viewColumns, Math.min(MAX_COLUMNS, column + 1));
		}
		state.selection = {
			anchor: extend ? state.selection.anchor : { row, column },
			focus: { row, column },
		};
		clampSelection();
		selectionChanged(grow);
	}
	/** Scroll just enough to bring the active cell into view. */
	function reveal(point = state.selection.focus) {
		const s = sheet();
		if (point.row >= s.frozenRows) {
			const frozen = offsets[Math.min(s.frozenRows, offsets.length - 1)] ?? 0,
				top = offsets[point.row] ?? 0,
				height = shownHeight(s, point.row),
				view = (grid.clientHeight || 420) - HEAD;
			if (top - frozen < grid.scrollTop) grid.scrollTop = top - frozen;
			else if (top + height > grid.scrollTop + view)
				grid.scrollTop = top + height - view;
		}
		if (point.column >= s.frozenColumns) {
			const frozen = columnLeft(s, s.frozenColumns),
				left = columnLeft(s, point.column),
				width = columnWidth(s, point.column),
				view = grid.clientWidth || 700;
			if (left - frozen < grid.scrollLeft) grid.scrollLeft = left - frozen;
			else if (left + width > grid.scrollLeft + view)
				grid.scrollLeft = left + width - view;
		}
		follow();
	}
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
		get save(): ReturnType<typeof createSheetSync>["save"] {
			return save;
		},
		get workbook(): ReturnType<typeof createSheetSync>["workbook"] {
			return workbook;
		},
		bridge,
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
		clear,
		get toggleFilter(): ReturnType<typeof createSheetFilters>["toggleFilter"] {
			return toggleFilter;
		},
		get download(): ReturnType<typeof createSheetSync>["download"] {
			return download;
		},
		dimensions,
		rowEls,
		switchTab,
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
		resetGrid,
		paintWindow,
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
	const {
		undo,
		redo,
		landed,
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
		history,
		undoLanded,
		external,
		save,
		download,
		connect,
		dispose,
	} = createSheetSync(context);
	const {
		lockReference,
		formulaInput,
		openFunctionMenu,
		assist,
		pickTarget,
		placePick,
		clearPickMarks,
		startEdit,
		commitCell,
		advance,
		commitFormula,
	} = createSheetFormulaEditor(context);
	function format(patch: Partial<OsWorkbookCellFormat> | null) {
		commitCell();
		const b = bounds();
		edit(() => {
			ensure(b.rowEnd, b.columnEnd);
			for (let row = b.rowStart; row <= b.rowEnd; row++)
				for (let col = b.columnStart; col <= b.columnEnd; col++) {
					const cell = sheet().rows[row]![col] ?? { input: "", value: null };
					sheet().rows[row]![col] = {
						...cell,
						...(patch
							? { format: { ...cell.format, ...patch } }
							: { format: undefined }),
					};
				}
		});
	}
	function clear() {
		commitCell();
		const b = bounds();
		edit(() => {
			for (let row = b.rowStart; row <= b.rowEnd; row++)
				for (let col = b.columnStart; col <= b.columnEnd; col++)
					if (sheet().rows[row]?.[col]) put(row, col, "");
		});
	}
	function switchTab(id: string) {
		if (state.busy || !state.draft || !state.available || state.destroyed)
			return;
		commitCell();
		commitFormula();
		if (id === sheet().id) return;
		touched.delete(id);
		state.tabBounds = undefined;
		state.draft.workbook!.activeSheetId = id;
		state.selection = {
			anchor: { row: 0, column: 0 },
			focus: { row: 0, column: 0 },
		};
		grid.scrollTop = grid.scrollLeft = 0;
		syncGrid();
		bridge.reportFocus?.(null);
		if (state.dirty) retainSoon();
	}
	const { command, structure, popover, openMenu, act, gridMenu } =
		createSheetMenus(context);
	const { toggleFilter, openFilter } = createSheetFilters(context);

	// ---- Pointer and keyboard -------------------------------------------------

	table.addEventListener("mousedown", (event) => {
		const td = (event.target as Element).closest<HTMLElement>("td[data-row]");
		if (!td || event.button !== 0 || event.target === state.editing) return;
		// Writing a formula: a click adds the cell to it instead of moving there.
		const target = pickTarget();
		if (target) {
			event.preventDefault();
			const at = {
				row: Number(td.dataset.row),
				column: Number(td.dataset.column),
			};
			state.picking = {
				input: target.input,
				start: target.slot.start,
				end: target.slot.end,
				anchor: at,
			};
			placePick(at);
			return;
		}
		commitCell();
		event.preventDefault();
		dragging = true;
		choose(Number(td.dataset.row), Number(td.dataset.column), event.shiftKey);
		grid.focus();
	});
	table.addEventListener("mouseover", (event) => {
		if (state.picking) {
			const td = (event.target as Element).closest<HTMLElement>("td[data-row]");
			if (td)
				placePick({
					row: Number(td.dataset.row),
					column: Number(td.dataset.column),
				});
			return;
		}
		if (!dragging) return;
		const td = (event.target as Element).closest<HTMLElement>("td[data-row]");
		if (!td) return;
		const row = Number(td.dataset.row),
			column = Number(td.dataset.column);
		if (
			row === state.selection.focus.row &&
			column === state.selection.focus.column
		)
			return;
		state.selection.focus = { row, column };
		selectionChanged();
	});
	table.addEventListener("click", (event) => {
		const button = (event.target as Element).closest<HTMLButtonElement>(
			".filter-btn",
		);
		if (button) openFilter(button, Number(button.dataset.column));
	});
	table.addEventListener("dblclick", (event) => {
		if ((event.target as Element).closest("td[data-row]")) startEdit();
	});
	tbody.addEventListener("click", (event) => {
		const head = (event.target as Element).closest<HTMLElement>(
			"th[data-head]",
		);
		if (!head) return;
		selectRow(Number(head.dataset.head), event.shiftKey);
		grid.focus();
	});
	const tabId = (event: Event) =>
		(event.target as Element).closest<HTMLElement>("[data-sheet]")?.dataset
			.sheet;
	tabButtons.addEventListener("click", (event) => {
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
			"-",
			act("Delete", "delete-sheet", { danger: true }),
		]);
	});
	const arrows: Record<string, { row: number; column: number }> = {
		ArrowUp: { row: -1, column: 0 },
		ArrowDown: { row: 1, column: 0 },
		ArrowLeft: { row: 0, column: -1 },
		ArrowRight: { row: 0, column: 1 },
	};
	const { findBar, showMatch, openFind } = createSheetFind(context);
	grid.onkeydown = (event) => {
		if (
			event.isComposing ||
			state.editing ||
			!state.draft ||
			state.busy ||
			!state.available
		)
			return;
		const mod = event.ctrlKey || event.metaKey,
			key = event.key.toLowerCase();
		if (mod && key === "f") {
			event.preventDefault();
			openFind();
			return;
		}
		if (mod && key === "g" && !findBar.hidden) {
			event.preventDefault();
			showMatch(event.shiftKey ? -1 : 1);
			return;
		}
		if (mod && ["s", "z", "y", "a", "b", "i", "u", "d", "r"].includes(key)) {
			event.preventDefault();
			if (key === "s") void save(true);
			else if (
				key === "z" &&
				!event.shiftKey &&
				state.offering &&
				landed.undoable
			)
				// The agent's change is the newest one: undo takes that back first.
				undoLanded();
			else if (key === "z")
				history(event.shiftKey ? redo : undo, event.shiftKey ? undo : redo);
			else if (key === "y") history(redo, undo);
			else if (key === "a") selectAll();
			else if (["b", "i", "u"].includes(key)) {
				const name =
					key === "b" ? "bold" : key === "i" ? "italic" : "underline";
				format({
					[name]:
						!sheet().rows[state.selection.focus.row]?.[
							state.selection.focus.column
						]?.format?.[name],
				});
			} else
				workbook((w) =>
					fillRange(w, sheet().id, bounds(), key === "d" ? "down" : "right"),
				);
			return;
		}
		const delta = arrows[event.key];
		if (delta) {
			event.preventDefault();
			const point = mod
				? jumpToDataEdge(sheet(), state.selection.focus, delta)
				: {
						row: state.selection.focus.row + delta.row,
						column: state.selection.focus.column + delta.column,
					};
			choose(point.row, point.column, event.shiftKey);
			reveal();
		} else if (event.key === "Tab" || event.key === "Enter") {
			event.preventDefault();
			advance(
				event.key === "Tab" ? "horizontal" : "vertical",
				event.shiftKey ? -1 : 1,
			);
		} else if (event.key === "Home" || event.key === "End") {
			event.preventDefault();
			choose(
				mod
					? event.key === "Home"
						? 0
						: dimensions().rows - 1
					: state.selection.focus.row,
				event.key === "Home" ? 0 : dimensions().columns - 1,
				event.shiftKey,
			);
			reveal();
		} else if (event.key === "PageDown" || event.key === "PageUp") {
			event.preventDefault();
			const page = Math.max(
				1,
				Math.floor(((grid.clientHeight || 420) - HEAD) / ROW) - 1,
			);
			choose(
				Math.max(
					0,
					state.selection.focus.row + (event.key === "PageDown" ? page : -page),
				),
				state.selection.focus.column,
				event.shiftKey,
			);
			reveal();
		} else if (event.key === "F2") {
			event.preventDefault();
			startEdit();
		} else if (
			event.key === "ContextMenu" ||
			(event.key === "F10" && event.shiftKey)
		) {
			event.preventDefault();
			reveal();
			const cell = cellAt(
					state.selection.focus.row,
					state.selection.focus.column,
				),
				box = cell?.getBoundingClientRect();
			if (cell && box) gridMenu(cell, { x: box.left + 8, y: box.bottom });
		} else if (event.key === "Delete" || event.key === "Backspace") {
			event.preventDefault();
			clear();
		} else if (event.key.length === 1 && !mod && !event.altKey) {
			event.preventDefault();
			startEdit(event.key);
		}
	};
	formula.maxLength = 8192;
	assist(formula as HTMLInputElement);
	q("#fx").addEventListener("mousedown", (event) => event.preventDefault());
	q("#lock-ref").addEventListener("mousedown", (event) =>
		event.preventDefault(),
	);
	q("#fx").onclick = (event) =>
		openFunctionMenu(event.currentTarget as HTMLElement);
	q("#filter-toggle").onclick = () => toggleFilter();
	q("#lock-ref").onclick = () => lockReference(formulaInput());
	formula.oninput = () => {
		if (!editable()) return;
		state.formulaDirty = true;
		retainSoon();
	};
	formula.onkeydown = (event) => {
		if (event.isComposing) return;
		if (event.key === "Enter") {
			event.preventDefault();
			commitFormula();
			grid.focus();
		} else if (event.key === "Escape") {
			event.preventDefault();
			state.formulaDirty = false;
			formula.blur();
			syncChrome();
			grid.focus();
			syncRetainedDraft();
			external();
		} else if (
			(event.ctrlKey || event.metaKey) &&
			event.key.toLowerCase() === "s"
		) {
			event.preventDefault();
			void save(true);
		}
	};
	root.addEventListener("keydown", (event) => {
		if (
			!event.defaultPrevented &&
			(event.ctrlKey || event.metaKey) &&
			event.key.toLowerCase() === "s"
		) {
			event.preventDefault();
			void save(true);
		}
	});

	formula.onchange = commitFormula;
	namebox.onkeydown = (event) => {
		if (event.key !== "Enter" || !state.draft) return;
		const d = dimensions(),
			next = parseRangeLabel(namebox.value, MAX_ROWS, MAX_COLUMNS);
		if (next) {
			state.tabBounds = undefined;
			state.selection = next;
			state.selection.anchor = clampCoordinate(
				next.anchor,
				MAX_ROWS,
				MAX_COLUMNS,
			);
			state.selection.focus = clampCoordinate(
				next.focus,
				MAX_ROWS,
				MAX_COLUMNS,
			);
			const rows =
					Math.max(state.selection.focus.row, state.selection.anchor.row) + 1,
				columns =
					Math.max(
						state.selection.focus.column,
						state.selection.anchor.column,
					) + 1;
			const grow = rows > d.rows || columns > d.columns;
			if (grow) {
				viewRows = Math.max(d.rows, rows);
				viewColumns = Math.max(d.columns, columns);
			}
			selectionChanged(grow);
			reveal();
			grid.focus();
		} else note("Enter a cell or range such as A1:C5.", true);
	};
	for (const button of formatToggles)
		button.onclick = () => {
			const key = button.dataset.format as
				| "bold"
				| "italic"
				| "underline"
				| "strike"
				| "wrap";
			format({
				[key]:
					!sheet().rows[state.selection.focus.row]?.[
						state.selection.focus.column
					]?.format?.[key],
			});
		};
	q<HTMLInputElement>("#font-size").onchange = (event) =>
		format({
			fontSize: Math.max(
				6,
				Math.min(
					96,
					Math.round(Number((event.target as HTMLInputElement).value) || 13),
				),
			),
		});
	q<HTMLInputElement>("#text-color").onchange = (event) =>
		format({ textColor: (event.target as HTMLInputElement).value });
	q<HTMLInputElement>("#fill-color").onchange = (event) =>
		format({ fillColor: (event.target as HTMLInputElement).value });
	q<HTMLSelectElement>("#align").onchange = (event) =>
		format({
			horizontalAlign: (event.target as HTMLSelectElement).value as
				| "left"
				| "right"
				| "center",
		});
	q<HTMLSelectElement>("#number-format").onchange = (event) =>
		format({
			numberFormat: (event.target as HTMLSelectElement)
				.value as OsWorkbookCellFormat["numberFormat"],
		});
	q<HTMLInputElement>("#decimals").onchange = (event) =>
		format({
			decimals: Math.max(
				0,
				Math.min(
					15,
					Math.round(Number((event.target as HTMLInputElement).value) || 0),
				),
			),
		});
	// The icon buttons drive the same fields the dropdown and number box did.
	const setField = (selector: string, value: string) => {
		const field = q<HTMLInputElement | HTMLSelectElement>(selector);
		field.value = value;
		field.dispatchEvent(new Event("change", { bubbles: true }));
	};
	for (const button of alignToggles)
		button.onclick = () => setField("#align", button.dataset.align!);
	const stepDecimals = (by: number) =>
		setField(
			"#decimals",
			String(
				Math.max(
					0,
					Math.min(15, Number(q<HTMLInputElement>("#decimals").value) + by),
				),
			),
		);
	q("#dec-less").onclick = () => stepDecimals(-1);
	q("#dec-more").onclick = () => stepDecimals(1);
	q("#clear-format").onclick = () => format(null);
	q("#undo").onclick = () => history(undo, redo);
	q("#redo").onclick = () => history(redo, undo);
	q("#clear").onclick = clear;
	q("#add-row").onclick = () => {
		if (!editable()) return;
		if (sheet().rows.length >= MAX_ROWS) {
			note(
				`A sheet can hold up to ${bridge.format.count(MAX_ROWS)} rows.`,
				true,
			);
			return;
		}
		workbook((w) => insertRows(w, sheet().id, sheet().rows.length, 1));
	};
	q("#add-column").onclick = () => {
		if (!editable()) return;
		if (sheet().columns.length >= MAX_COLUMNS) {
			note(`A sheet can hold up to ${MAX_COLUMNS} columns.`, true);
			return;
		}
		workbook((w) => insertColumns(w, sheet().id, sheet().columns.length, 1));
	};
	q("#add-sheet").onclick = () => structure("add-sheet");
	q("#add-chart").onclick = () => {
		if (!editable()) return;
		const current = sheet();
		if ((current.charts?.length ?? 0) >= 100) {
			note("A sheet can hold up to 100 charts.", true);
			return;
		}
		const selected = bounds();
		ensure(selected.rowEnd, selected.columnEnd);
		const id = `chart-${crypto.randomUUID()}`;
		const chart: OsWorkbookChart = {
			id,
			type: "line",
			range: workbookRangeText(selected),
			title: `Chart ${current.charts?.length ? current.charts.length + 1 : 1}`,
			xAxisTitle: "",
			yAxisTitle: "",
			legend: true,
			firstRowHeaders: false,
			firstColLabels: selected.columnStart < selected.columnEnd,
			smooth: false,
			x:
				INDEX +
				current.columns
					.slice(0, selected.columnEnd + 1)
					.reduce((sum, column) => sum + column.width, 0) +
				16,
			y: HEAD + (offsets[selected.rowStart] ?? selected.rowStart * ROW),
			width: 520,
			height: 320,
		};
		workbook((value) => ({
			...value,
			sheets: value.sheets.map((item) =>
				item.id === current.id
					? { ...item, charts: [...(item.charts ?? []), chart] }
					: item,
			),
		}));
	};
	q("#add-pivot").onclick = () => {
		if (!editable()) return;
		const current = sheet(),
			selected = bounds();
		ensure(selected.rowEnd, selected.columnEnd);
		const fields = osWorkbookPivotFields(current, selected);
		if (fields.length < 2) {
			note("Select a row label and at least one value column.", true);
			return;
		}
		if (state.draft!.workbook!.sheets.length >= 32) {
			note("A workbook can hold up to 32 sheets.", true);
			return;
		}
		const pivot: OsWorkbookPivot = {
			sourceSheetId: current.id,
			sourceRange: workbookRangeText(selected),
			rowField: fields[0]!.name,
			columnField: fields.length >= 3 ? fields[1]!.name : "",
			valueField: fields.length >= 3 ? fields[2]!.name : fields[1]!.name,
			aggregate: "sum",
			showRowTotals: true,
			showColumnTotals: true,
			filterField: "",
			filterValues: [],
		};
		let name = "Pivot",
			suffix = 2;
		while (
			state.draft!.workbook!.sheets.some(
				(item) => item.name.toLowerCase() === name.toLowerCase(),
			)
		)
			name = `Pivot ${suffix++}`;
		const next = refreshPivotSheet(
			current,
			pivot,
			`pivot-${crypto.randomUUID()}`,
			name,
		);
		if (!next) {
			note("This selection is too large or does not fit a pivot table.", true);
			return;
		}
		workbook((value) => ({
			...value,
			activeSheetId: next.id,
			sheets: [...value.sheets, next],
		}));
	};
	tabs.onchange = () => switchTab(tabs.value);
	q("#sum").onclick = () => workbook((w) => autoSum(w, sheet().id, bounds()));
	q("#fill-down").onclick = () =>
		rangeWorkbook((w) => fillRange(w, sheet().id, bounds(), "down"));
	q("#fill-right").onclick = () =>
		rangeWorkbook((w) => fillRange(w, sheet().id, bounds(), "right"));
	for (const [id, direction] of [
		["#sort-asc", "ascending"],
		["#sort-desc", "descending"],
	] as const)
		q(id).onclick = () =>
			workbook((w) =>
				sortRange(
					w,
					sheet().id,
					bounds(),
					state.selection.focus.column,
					direction,
				),
			);

	// ---- Page wiring ------------------------------------------------------------

	const mouseup = () => {
		dragging = false;
		// A picked range stays outlined only while it is being chosen.
		if (state.picking) {
			const input = state.picking.input;
			state.picking = undefined;
			clearPickMarks();
			input.focus();
		}
	};
	document.addEventListener("mouseup", mouseup);
	grid.addEventListener(
		"scroll",
		() => {
			state.closeMenu?.();
			if (scrollQueued) return;
			scrollQueued = true;
			// One window update per frame, however many scroll events arrive.
			frame(() => {
				scrollQueued = false;
				if (state.draft && !state.destroyed) follow();
			});
		},
		{ passive: true },
	);
	/** Hide the least needed tool groups until the toolbar fits on one row. */
	function fitToolbar() {
		const groups = [...toolbar.querySelectorAll<HTMLElement>(".group")];
		for (const group of groups) group.hidden = false;
		for (let priority = 6; priority > 1; priority--) {
			if (toolbar.scrollWidth <= toolbar.clientWidth) break;
			for (const group of groups)
				if (Number(group.dataset.priority) === priority) group.hidden = true;
		}
	}
	const observer =
		typeof ResizeObserver === "function"
			? new ResizeObserver(() => {
					fitToolbar();
					if (state.draft && state.available && !state.destroyed) measure();
				})
			: undefined;
	observer?.observe(grid);
	observer?.observe(toolbar);
	await connect();
	return { dispose: () => dispose(observer, mouseup), save: () => save(true) };
}
