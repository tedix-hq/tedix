export const OFFICE_FIGURE_CSS = `
:is(.office-figures,.doc-export-dialog){box-sizing:border-box;width:min(480px,calc(100% - 24px));max-height:calc(100% - 24px);overflow:auto;padding:16px;border:1px solid var(--edge,var(--line));border-radius:12px;background:var(--card,var(--surface,var(--bg)));color:var(--fg);overflow-wrap:anywhere}
:is(.office-figures,.doc-export-dialog)::backdrop{background:#0006}
:is(.office-figures,.doc-export-dialog) h2{font-size:18px;margin:0}
:is(.office-figures,.doc-export-dialog) p{margin:10px 0}
.office-figures form,.office-figures label,.office-figures li{display:grid;gap:4px;min-width:0}
.office-figures form{gap:8px}
:is(.office-figures :is(select,input,button),.doc-export-dialog button){box-sizing:border-box;max-width:100%;min-height:36px;padding:4px 8px;border:1px solid var(--edge,var(--line));border-radius:6px;background:var(--bg);color:inherit;font:inherit}
:is(.office-figures,.doc-export-dialog) button:enabled{cursor:pointer}
:is(.office-figures,.doc-export-dialog) button:enabled:hover{background:var(--hov,color-mix(in srgb,var(--fg) 6%,var(--bg)))}
.office-figures button:disabled{opacity:.55}
:is(.office-figures-actions,.doc-dialog-actions){display:flex;flex-wrap:wrap;justify-content:end;gap:8px}
.office-figures ul{display:grid;gap:8px;margin:0;padding:0}
.office-figures li{border:1px solid var(--edge,var(--line));border-radius:8px;padding:8px;justify-items:start}
@media(pointer:coarse){:is(.office-figures :is(select,input,button),.doc-export-dialog button){min-height:44px}}
`;
