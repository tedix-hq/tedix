export const SHEETS_DECLARATION = `
/** Canonical Sheet outputs. Formula strings start with '='; preserve workbook fields on replacement. Color cells by value with a sheet's colorRules in the workbook, e.g. {id:'late',range:'C2:C40',when:'beforeToday',textColor:'#9c0006',fillColor:'#ffc7ce'}; when: greaterThan|greaterOrEqual|lessThan|lessOrEqual|between|equal|notEqual|contains (with value, value2 as strings), beforeToday|empty|notEmpty. */
interface SheetContent {
  kind:"sheet"; columns:string[]; rows:Array<Array<string|number|boolean|null>>;
  workbook?:Record<string,unknown>;
}
interface SheetDetail extends OutputSummary {content:SheetContent}
interface Sheets {
  read(input:{outputId:string}):Promise<SheetDetail>;
  /** For "show only", filter the active sheet in place. Never replace or delete rows to filter. Read first. row is the zero-based header row, endRow the inclusive last data row; columns:[] covers all columns. Preserve unrelated criteria/conditions. Value tokens: s:text, n:12, b:1 or b:0, z: for blank. For overdue unpaid, use dateBefore on the due column with today's ISO date and openBalance on the amount column (paidColumn for payments), or a status value if the sheet uses statuses. Pass null to clear. Name the one-based reviewRows in your reply: those rows have missing or invalid comparison values. If the requested rule cannot be expressed, explain rather than changing the data. */
  filter(input:{outputId:string;expectedRevision:number;filter:{row:number;endRow:number;columns:number[];criteria:Record<string,string[]>;conditions?:Record<string,{kind:"dateBefore";day:string}|{kind:"openBalance";paidColumn?:number}>}|null}):Promise<SheetDetail & {reviewRows:number[]}>;
  /** Render a saved chart as a self-contained SVG, or return null if the chart has no data. Get sheetId and chartId from the workbook. Use src and text in a contained SVG canvas element via presentations.edit; keep the input in props.sheetChart for refreshes. This copies the chart without sharing the Sheet. */
  readChart(input:{outputId:string;sheetId:string;chartId:string}):Promise<{src:string;text:string}|null>;
  /** Replaces the sheet at its current revision. Applied at once in Auto; staged for the person's review in the asking modes. */
  replace(input:{outputId:string;expectedRevision:number;content:SheetContent}):Promise<SheetDetail>;
  /** Writes a bounded rectangle into the active sheet, preserving other sheets and cell formats. Does not recalculate formula values. Applied at once in Auto; staged for the person's review in the asking modes. */
  edit(input:{outputId:string;expectedRevision:number;startRow:number;startColumn:number;cells:Array<Array<string|number|boolean|null>>}):Promise<SheetDetail>;
}`.trim();
