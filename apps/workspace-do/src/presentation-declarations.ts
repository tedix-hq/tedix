export const PRESENTATION_BINDING_DECLARATION = `
/** Canonical presentations shared by Slides apps and the native editor. */
interface PresentationContent {kind:"presentation";slides:Array<{title:string;bullets:string[];notes?:string}>;deck?:unknown}
interface PresentationDetail extends OutputSummary {content:PresentationContent}
interface Presentations {
  read(input:{outputId:string}):Promise<PresentationDetail>;
  /** Preserve deck when replacing content. Applied at once in Auto; staged for the person's review in the asking modes. */
  replace(input:{outputId:string;expectedRevision:number;content:PresentationContent}):Promise<PresentationDetail>;
  /** Ordered slide edits preserve canvas layout and revision history. For a table, include an element with type "table", id, x, y, width, height, and props.rows (a rectangular string[][]) in canvas.elements. A supplied elements list replaces the slide's existing elements. Applied at once in Auto, staged in the asking modes; an edit with a delete op waits for the person's approval. */
  edit(input:{outputId:string;expectedRevision:number;ops:Array<{op:"insert"|"replace";index:number;slide:{title:string;bullets?:string[];notes?:string;canvas?:unknown}}|{op:"delete";index:number}|{op:"move";from:number;to:number}>}):Promise<PresentationDetail>;
}`.trim();
