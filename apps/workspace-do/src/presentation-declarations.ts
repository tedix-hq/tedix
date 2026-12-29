export const PRESENTATION_BINDING_DECLARATION = `
/** Canonical presentations shared by Slides apps and the native editor. */
interface PresentationContent {kind:"presentation";slides:Array<{title:string;bullets:string[];notes?:string}>;deck?:unknown}
interface SlideLayoutWarning {slide:number;kind:"text_overflow"|"overlap";elementId:string;placeholderId?:string;overlapsWith?:string}
interface PresentationDetail extends OutputSummary {content:PresentationContent;layoutWarnings?:SlideLayoutWarning[]}
interface PresentationLook {id:string;title:string;layouts:Array<{id:string;name:string;placeholders:Array<{id:string;type:string;prompt?:string;width:number;height:number}>}>}
interface SlideOutline {title:string;notes?:string;layoutId?:string;placeholderText?:Array<{id:string;text:string}>;bullets?:string[];canvas?:{elements?:unknown[]; [key:string]:unknown}}
interface Presentations {
  /** Start here when making a deck. Follow nextOffset even on empty pages. Use the look and layout names and placeholder prompts to choose how to tell the story. */
  listLooks(input?:{offset?:number}):Promise<{looks:PresentationLook[];nextOffset:number|null}>;
  /** Read the deck with estimated text overflow and overlaps. */
  read(input:{outputId:string}):Promise<PresentationDetail>;
  /** Preserve deck when replacing content. Applied at once in Auto; staged for the person's review in the asking modes. */
  replace(input:{outputId:string;expectedRevision:number;content:PresentationContent}):Promise<PresentationDetail>;
  /** Create an empty presentation with outputs.create and fill it here. Pass lookOutputId only on the first edit. If the look has layouts, choose layoutId and fill placeholderText by ID; otherwise use title and bullets. Use one message per slide and write notes. Use sheets.readChart for a saved Sheet chart. If the sheet only has numbers, read the cells and put them in an element of type "chart" with props.chart {type:"column"|"line"|"area"|"pie"|"stackedBar", categories:string[], series:Array<{name:string;values:number[]}>}. With layoutId, canvas.elements holds only extra visuals (such as a chart or a table with props.rows). Without a layout, an elements list replaces the slide's elements. Fix layoutWarnings before saying the deck is ready. Indices follow earlier ops. Applied at once in Auto, staged in asking modes; deleting slides may require approval. */
  edit(input:{outputId:string;expectedRevision:number;lookOutputId?:string;ops:Array<{op:"insert"|"replace";index:number;slide:SlideOutline}|{op:"delete";index:number}|{op:"move";from:number;to:number}>}):Promise<PresentationDetail & {layoutWarnings:SlideLayoutWarning[]}>;
}`.trim();
