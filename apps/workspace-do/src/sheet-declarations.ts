export const SHEETS_DECLARATION = `
/** Canonical Sheet outputs. Formula strings start with '='; preserve workbook fields on replacement.
 * For color rules, read the sheet and use replace with the same workbook and revision. Add to the target workbook sheet's colorRules. For repeated names on the same day, use {id:'repeat-shift',range:'A2:A22',when:'repeated',compareColumn:6,fillColor:'#ffc7ce'}. Use a single-column range. compareColumn is zero-based (6 is G); omit it to match only the target column. Empty cells never count.
 * Other conditions: greaterThan|greaterOrEqual|lessThan|lessOrEqual|between|equal|notEqual|contains (with value, value2 as strings), beforeToday|empty|notEmpty. */
interface SheetContent {
  kind:"sheet"; columns:string[]; rows:Array<Array<string|number|boolean|null>>;
  workbook?:Record<string,unknown>;
}
interface SheetDetail extends OutputSummary {content:SheetContent}
type SheetCellSource = {
  outputId: string; revision: number;
  locator: FileSourceLocator | { kind: "image"; x: number; y: number; width: number; height: number };
};
interface Sheets {
  read(input:{outputId:string}):Promise<SheetDetail & {columnHeaders:Array<string|null>}>;
  /** For "show only", filter the active sheet in place. Never replace or delete rows to filter. Read first. If the field names are columnHeaders above the grid and grid row 1 contains data, pass row:-1 to filter starting with that first data row. If the names are in grid cells, row is their zero-based grid row. endRow is the inclusive last data row; columns:[] covers all columns. Preserve unrelated criteria/conditions. Value tokens: s:text, n:12, b:1 or b:0, z: for blank. For overdue unpaid, use dateBefore on the due column with today's ISO date and openBalance on the amount column (paidColumn for payments), or a status value if the sheet uses statuses. Pass null to clear. reviewRows are one-based rows the filter cannot compare because a date or amount is missing or unreadable. When there are any, say in your reply what reviewNote says: which rows, and that they stay visible even if they do not match. If the requested rule cannot be expressed, explain rather than changing the data. */
  filter(input:{outputId:string;expectedRevision:number;filter:{row:number;endRow:number;columns:number[];criteria:Record<string,string[]>;conditions?:Record<string,{kind:"dateBefore";day:string}|{kind:"openBalance";paidColumn?:number}>}|null}):Promise<SheetDetail & {reviewRows:number[];reviewNote?:string}>;
  /** Render a saved chart as a self-contained SVG, or return null if the chart has no data. Get sheetId and chartId from the workbook. Use src and text in a contained SVG canvas element via presentations.edit; keep the input in props.sheetChart for refreshes. This copies the chart without sharing the Sheet. */
  readChart(input:{outputId:string;sheetId:string;chartId:string}):Promise<{src:string;text:string}|null>;
  /** Replaces the sheet at its current revision. Applied at once in Auto; staged for the person's review in the asking modes. */
  replace(input:{outputId:string;expectedRevision:number;content:SheetContent}):Promise<SheetDetail>;
  /** Turn a column of text amounts or dates into real numbers or dates, as the Clean up columns button does. Use this, not edit, replace or formulas. Results, dates shown as dates, go in a new last column of the active sheet; the original column stays. Read first and take the format from the values: de-DE (1.234,56) or en-US (1,234.56) for amounts; dmy, mdy or ymd for dates. column is zero-based. Set firstRowIsHeader when grid row 1 holds headings. Convert one column per call and pass the returned revision to the next call. Values that are not clear stay as entered and come back in conversion.unchanged: name each cell and its text in your reply and ask which reading is right; never guess. After the answer, write that value into the result column with edit. Applied at once in Auto; staged for the person's review in the asking modes. */
  convert(input:{outputId:string;expectedRevision:number;column:number;format:"de-DE"|"en-US"|"dmy"|"mdy"|"ymd";firstRowIsHeader?:boolean}):Promise<SheetDetail & {conversion:{resultColumn:number;converted:number;blank:number;unchanged:Array<{cell:string;text:string;reason:"ambiguous"|"invalid"|"format"|"leadingZero"}>}}>;
  /** Writes a bounded rectangle into the active sheet, preserving other sheets and cell formats. Write a single date as =DATE(2026,11,15), which shows as a date; never as a day count such as 46341. Does not recalculate formula values. Applied at once in Auto; staged for the person's review in the asking modes.
   * To attach an exact file version and location to one figure, pass source with cells: [] or one numeric cell. For a photo use a selected photo area link: take outputId from the path, revision from sourceVersion and locator from sourceLocation. x, y, width and height are whole percentages of the photo. Ask for the selected area if it is missing. Omit source to keep it on a correction, or pass null to remove it. */
  edit(input:{outputId:string;expectedRevision:number;startRow:number;startColumn:number;cells:Array<Array<string|number|boolean|null>>;source?:SheetCellSource|null}):Promise<SheetDetail>;
}`.trim();
