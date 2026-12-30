export const SHEETS_DECLARATION = `
/** Canonical Sheet outputs. Formula strings start with '='; preserve workbook fields on replacement. Color cells by value with a sheet's colorRules in the workbook, e.g. {id:'late',range:'C2:C40',when:'beforeToday',textColor:'#9c0006',fillColor:'#ffc7ce'}; when: greaterThan|greaterOrEqual|lessThan|lessOrEqual|between|equal|notEqual|contains (with value, value2 as strings), beforeToday|empty|notEmpty. */
interface SheetContent {
  kind:"sheet"; columns:string[]; rows:Array<Array<string|number|boolean|null>>;
  workbook?:Record<string,unknown>;
}
interface SheetDetail extends OutputSummary {content:SheetContent}
interface Sheets {
  read(input:{outputId:string}):Promise<SheetDetail>;
  /** Render a saved chart as a self-contained SVG, or return null if the chart has no data. Get sheetId and chartId from the workbook. Use src and text in a contained SVG canvas element via presentations.edit; keep the input in props.sheetChart for refreshes. This copies the chart without sharing the Sheet. */
  readChart(input:{outputId:string;sheetId:string;chartId:string}):Promise<{src:string;text:string}|null>;
  /** Replaces the sheet at its current revision. Applied at once in Auto; staged for the person's review in the asking modes. */
  replace(input:{outputId:string;expectedRevision:number;content:SheetContent}):Promise<SheetDetail>;
  /** Writes a bounded rectangle into the active sheet, preserving other sheets and cell formats. Does not recalculate formula values. Applied at once in Auto; staged for the person's review in the asking modes. */
  edit(input:{outputId:string;expectedRevision:number;startRow:number;startColumn:number;cells:Array<Array<string|number|boolean|null>>}):Promise<SheetDetail>;
}`.trim();
