import type {
	OsWorkbookCellFormat,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	clampCoordinate,
	columnLabel,
	filteredRows,
	parseRangeLabel,
	rangeLabel,
	selectedBounds,
	selectionStats,
	type Selection,
	type CopiedCells,
	type Bounds,
} from "../lib/sheet-grid";
import { iconButton } from "./editor-icons";
import {
	EDITOR_SAVE_STATUS,
	EDITOR_SAVE_STATUS_CSS,
} from "./editor-save-status";
import {
	OS_SHEET_MAX_COLUMNS,
	OS_SHEET_MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";
import { createSheetFormulaEditor } from "./sheet-formula-editor";
import { createSheetFilters } from "./sheet-filters";
import { createSheetMenus } from "./sheet-menus";
import { createSheetFind } from "./sheet-find";
import { createSheetCharts } from "./sheet-charts";
import { createSheetCommands } from "./sheet-commands";
import {
	COLUMN,
	HEAD,
	INDEX,
	ROW,
	createSheetGridPaint,
} from "./sheet-grid-paint";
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
	let scrollQueued = false;
	let statsQueued = false;
	// Tabs someone else changed while this person was on another one.
	const touched = new Set<string>();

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
	const { renderCharts } = createSheetCharts({
		state,
		chartLayer,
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
		layoutRows(s, d.rows);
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
		get clear(): ReturnType<typeof createSheetCommands>["clear"] {
			return clear;
		},
		get toggleFilter(): ReturnType<typeof createSheetFilters>["toggleFilter"] {
			return toggleFilter;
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
	const sheetSync = createSheetSync(context);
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
		commitFormula,
	} = sheetEditor;
	const { clear, switchTab } = createSheetCommands({
		state,
		root,
		grid,
		formula,
		tabs,
		formatToggles,
		alignToggles,
		q,
		bridge,
		sheet,
		bounds,
		dimensions,
		touched,
		put,
		cellAt,
		choose,
		reveal,
		selectAll,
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
	const { findBar, showMatch, openFind } = createSheetFind(context);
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
