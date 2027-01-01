import { BINDING_NAMES } from "./binding-names";
import { CHAT_ACTION_DECLARATIONS } from "./chat-action-declarations";
import { CHAT_BINDING_DECLARATIONS } from "./chat-binding-declarations";
import { OUTPUT_AND_APP_DECLARATIONS } from "./output-and-app-declarations";
import { WORKSPACE_SERVICE_DECLARATIONS } from "./workspace-service-declarations";

export const SHARED_TYPES = `
type OutputKind = "document" | "sheet" | "presentation" | "video";
interface OutputSummary {
  id: string; kind: OutputKind; title: string; status: "active" | "archived";
  revision: number; revisionId: string | null; updatedAt: string;
  folderPath: string | null; pinned: boolean; savedAs?: "look" | "template";
  folderArchive?: { id: string; path: string };
}
/** Use outputIds for up to 200 files from this workspace in one call. Review batch refusals by ID. */
type OutputSelection = { outputId: string } | { outputIds: string[] };
/** In Auto these actions apply at once; the asking modes stage them for review, and Read only refuses. */
interface WorkspaceFileActionResult {
  item: { id: string; workspaceId: string; name: string; status: "active" | "archived" | "removed"; revisionId?: string | null };
  /** For outputIds: the files changed and the reasons any others were refused. No single-click undo for a batch. */
  batch?: { applied: WorkspaceFileActionResult["item"][]; refused: Array<{outputId: string; code: string; message: string}> };
  /** Fields of a template that got no value and still stand in the copy. */
  openFields?: string[];
  /** Present while the action is waiting on this chat's review card. */
  staged?: string;
  approvalId?: string;
}
/** Body shapes follow the workspace output content schema. */
type DocumentBlock = { type: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { type: "paragraph" | "quote" | "callout"; text: string }
  | { type: "list"; ordered?: boolean; items: string[] }
  | { type: "checklist"; items: Array<{text:string;checked:boolean}> }
  | { type: "toggle"; summary:string; text:string }
  | { type: "divider" }
  /** Lists the headings by itself; write no list of headings by hand. */
  | { type: "tableOfContents" }
  | { type: "table"; headers:string[]; rows: string[][]; align?:Array<"left" | "center" | "right" | null>; widths?:number[] }
  | { type: "code"; language?: string; text: string };
/** Preserve richText, file and appearance when replacing a body. Use edit() to change orientation on its own. */
interface DocumentContent { kind:"document"; blocks:DocumentBlock[]; richText?:{type:"doc";content:unknown[]}; file?:{workspaceId:string;resourceId:string}; appearance?:{look?:{orientation?:"portrait"|"landscape"}} }
interface DocumentDetail extends OutputSummary {content:DocumentContent; fileText?: UploadedFileText}
type SheetCell = string | number | boolean | null;
type OutputContent =
  | DocumentContent
  | { kind: "sheet"; columns: string[]; rows: SheetCell[][] }
  | { kind: "presentation"; slides: Array<{ title: string; bullets?: string[]; notes?: string }> };
type FileSourceLocator =
  | { kind: "pdf"; page: number }
  | { kind: "workbook"; sheet: string; range: string }
  | { kind: "text"; firstLine: number; lastLine: number };
type UploadedFileText =
  | { readable: true; text: string; startLine: number; endLine: number; totalLines: number; nextStartLine: number | null; nextStartChar?: number; note?: string; page?: number; format?: string; revision?: number }
  | { readable: false; reason: string };
interface OutputDetail extends OutputSummary { content: OutputContent | null; fileText?: UploadedFileText }
`.trim();

export const BINDING_DECLARATIONS: Record<
	(typeof BINDING_NAMES)[number],
	string
> = {
	...CHAT_BINDING_DECLARATIONS,
	...CHAT_ACTION_DECLARATIONS,
	...OUTPUT_AND_APP_DECLARATIONS,
	...WORKSPACE_SERVICE_DECLARATIONS,
};

export function describeBinding(name: string): string | null {
	const known = BINDING_NAMES.find((binding) => binding === name);
	return known ? `${SHARED_TYPES}\n\n${BINDING_DECLARATIONS[known]}` : null;
}
