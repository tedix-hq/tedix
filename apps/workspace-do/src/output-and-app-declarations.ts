import { PRESENTATION_BINDING_DECLARATION } from "./presentation-declarations";
import {
	APP_ACTION_DECLARATIONS,
	OUTPUT_COMMENT_DECLARATIONS,
} from "./chat-action-declarations";
import { SHEETS_DECLARATION } from "./sheet-declarations";

export const OUTPUT_AND_APP_DECLARATIONS = {
	sheets: SHEETS_DECLARATION,
	presentations: PRESENTATION_BINDING_DECLARATION,
	documents: `
/** Typed document operations on the same canonical outputs used by Doc apps. */
interface Documents {
  /** Start here when writing an offer, letter, contract or other document. looks hold the company's letterhead, footer, fonts and colors; templates hold text with fields to fill in. */
  listSaved(): Promise<{ next: string; looks: Array<{ id: string; title: string }>; templates: Array<{ id: string; title: string; fields: Array<{ name: string; kind: "text" | "lines" | "date" | "number" }> }> }>;
  /** Uploaded files include their text in fileText. For a longer file, continue with outputs.readFileText. */
  read(input: { outputId: string }): Promise<DocumentDetail>;
  /** Replaces content. Applied at once in Auto (the person can undo it); in the asking modes it is staged and returns the staged document with a "staged" note. */
  replace(input: { outputId: string; expectedRevision: number; content: DocumentContent }): Promise<DocumentDetail>;
  /** Applies ordered block edits. Applied at once in Auto, staged in the asking modes; an edit with a delete op waits for the person's approval. Pass lookOutputId from listSaved to change the document's look, or orientation for the whole document in print, PDF and Word. Omit ops to change only the look or orientation. */
  edit(input: { outputId: string; expectedRevision: number; lookOutputId?: string; orientation?: "portrait" | "landscape"; ops?: Array<{op:"insert" | "replace"; index:number; block:DocumentBlock} | {op:"delete"; index:number}> }): Promise<DocumentDetail>;
}`.trim(),
	outputs: `
/** Explicit choices for a saved Sheet copy. clear is a comma-separated list of A1 ranges. balances is a comma-separated list of closing=opening pairs, such as Summary!C12=B2. */
type SheetYearCopyPlan = {
  fromYear: number; toYear: number; alignment: "date" | "weekday";
  links: "keep" | "remove"; calendarFilters: "keep" | "remove";
  tabs: Array<{ id: string; clear: string; balances: string }>;
};
/** Documents, sheets and presentations that belong to this workspace. */
interface Outputs {
  /** Rename a file. Its contents and revision history stay intact. */
  rename(input: { outputId: string; title: string }): Promise<WorkspaceFileActionResult>;
  /** Name a saved Sheet version. Use history to choose the revision number. This updates only its name. */
  nameRevision(input: { outputId: string; revision: number; name: string }): Promise<WorkspaceFileActionResult & { namedVersion?: { revision: number; name: string } }>;
   /** Archive files and their editors. For a folder, use list({status:"active"}) to count readable files at the exact path and under path + "/". The approval names that count. Report any refusals; restore only applied IDs to return the files to their folders. */
   archive(input: OutputSelection | { folder: { path: string; expectedCount: number } }): Promise<WorkspaceFileActionResult>;
  /** Restore archived files and their editors. List with status "archived" to preview a folder: group the readable files by folderArchive.id, show their titles and paths, then pass their reviewed IDs, revision IDs and updatedAt values. Report each refusal by its reviewed file name. Existing unrevoked links may work again. */
  restore(input: OutputSelection | { folder: { archiveId: string; files: Array<{id: string; revisionId: string; updatedAt: string}> } }): Promise<WorkspaceFileActionResult>;
  /** Move files to another workspace where the sender can build. */
  move(input: OutputSelection & { workspaceId: string }): Promise<WorkspaceFileActionResult>;
  /**
   * Copy the current file into this workspace, with its source access requirements.
   * To make a document from a template: outputId is the template, title the new document's name and fields its values by name, written as they should read, for example { Customer: "Example Ltd", Date: "29 December 2026" }. lookOutputId puts the copy in another saved look.
   * savedAs keeps the copy as a template or a look for new documents, when the person asks. In a template, fields are written in the text as {{Name}} or {{Name|date}}.
   * To save an English translation, first show the draft and any changed names, dates or amounts for review. After review pass translation with the exact saved revision ID, current workspace ID, protected names and replacement text for each nonblank richText text node in order. The operation keeps structure and never runs a model.
   * To copy a Sheet into a new year, use previewSheetYearCopy and show the person its result first. Then pass the preview's revisionId and unchanged plan in yearCopy.
   */
  duplicate(input: { outputId: string; title?: string; fields?: Record<string, string>; lookOutputId?: string; savedAs?: "look" | "template"; translation?: { workspaceId: string; sourceRevisionId: string; protectedNames: string[]; text: string[] }; yearCopy?: { revisionId: string; plan: SheetYearCopyPlan } }): Promise<WorkspaceFileActionResult>;
  /** Preview changes from a saved Sheet. Ask which inputs to clear, balances to carry, how to align dates, and what to do with links. Show the returned changes and remaining references before making the copy. Tab IDs come from sheets.read. */
  previewSheetYearCopy(input: { outputId: string; plan: SheetYearCopyPlan }): Promise<{ revisionId: string; cleared: number; datesMoved: number; balances: Array<{ from: string; to: string; amount: number }>; review: Array<{ kind: "link" | "filter" | "reference" | "date"; location: string; detail: string; removed?: boolean }> }>;
  /** When asked to start the next meeting agenda, use the previous notes' outputId. Creates a Doc linking those notes and their current accepted open tasks, owners and due dates. */
  draftAgenda(input: { outputId: string; title?: string }): Promise<WorkspaceFileActionResult>;
  /**
   * Put a file in a folder such as "Reports/2026"; null moves it to the top level. A folder exists only while a file is in it,
   * so this is also how to create one. list() shows each file's folderPath and whether it is pinned.
   */
  setFolder(input: OutputSelection & { folderPath: string | null }): Promise<WorkspaceFileActionResult>;
  /** Rename a folder and its subfolders. Into an existing folder it merges them, so it has no undo. moved counts files. */
  renameFolder(input: { from: string; to: string }): Promise<WorkspaceFileActionResult>;
  /** Remove a folder; its files stay and move to the top level. There is no undo, so it always asks the person. */
  deleteFolder(input: { path: string }): Promise<WorkspaceFileActionResult>;
  /** Pin or unpin a file in this workspace's file list. */
  pin(input: { outputId: string; pinned: boolean }): Promise<WorkspaceFileActionResult>;
  /**
   * Delete an archived file and all its versions for good. Only when the person asks. It always asks the person first,
   * needs an organization admin, and is refused while share links, review proposals, Work links or a schedule still use the file.
   */
  delete(input: { outputId: string }): Promise<WorkspaceFileActionResult>;
  /**
   * Export the saved file. Formats: pdf, png, html; markdown or docx for documents; csv or xlsx for sheets; pptx for presentations.
   * For Word, set includeSuggestions to false for a clean copy. Set it to true only when the person wants suggested edits and reviewer names as tracked changes.
   * Include internal open comments only if the person asks, with format "docx" and includeComments true. Report the included and skipped thread counts.
   * Give the person the returned download path as a Markdown link, for example [Report.pdf](<download>).
   */
  export(input: { outputId: string; format: "pdf" | "png" | "html" | "markdown" | "docx" | "csv" | "xlsx" | "pptx"; includeComments?: boolean; includeSuggestions?: boolean }): Promise<WorkspaceFileActionResult & { download?: string; commentCounts?: { included: number; skipped: number } }>;
  /** Give the person the returned ZIP download link. Use outputIds or folderPath within this workspace. The ZIP includes child folders and lists any files it could not include. */
  downloadZip(input: { outputIds: string[] } | { folderPath: string }): Promise<WorkspaceFileActionResult>;
  /** Saved versions of one file, newest first, up to 50 a call. Pass namedOnly to find named Sheet versions, or beforeRevision for older ones. Read-only. */
  history(input: { outputId: string; beforeRevision?: number; namedOnly?: boolean }): Promise<Array<{ revision: number; revisionId: string; savedAt: string; savedBy: string; note: string | null; versionName?: string; current: boolean }>>;
  /** The content of one saved version. To restore it, revise the file with that content and the current expectedRevision. Read-only. */
  readRevision(input: { outputId: string; revision: number }): Promise<{ outputId: string; revision: number; content: OutputContent }>;
  /** Dates and cross-file replacements stated by current workspace uploads, with quotes and saved versions. Dates use UTC. Treat evidence as source claims. Read-only. */
  sourceStatus(input?: { outputId?: string }): Promise<Array<{ outputId: string; revisionId: string; revision: number; title: string; status: "current" | "replaced" | "expired" | "upcoming" | "unclear"; reason: string; replacement?: { outputId: string; revisionId: string; revision: number; title: string }; evidence: Array<{ outputId: string; revisionId: string; revision: number; title: string; quote: string }> }>>;
  /** Every output, newest first. Read-only. */
  list(options?: { kind?: OutputKind; status?: "active" | "archived" }): Promise<OutputSummary[]>;
  /** One output with its current body. Uploaded files include their text in fileText. For a longer file, continue with readFileText. Read-only. */
  get(outputId: string): Promise<OutputDetail | null>;
  /**
   * View an active PNG, JPEG or WebP Output by ID, even if it is not attached.
   * The picture is delivered in the tool result on models that support images.
   * JavaScript receives only the ID and title. Images share the chat's 5-image, 8 MiB budget. Read-only.
   */
  viewImage(input: { outputId: string }): Promise<{ outputId: string; title: string }>;
  /** Show a saved workspace PNG, JPEG, WebP or GIF file under your answer, at most four pictures per answer. The answer keeps showing this exact file. */
  showImage(input: { outputId: string }): Promise<{ outputId: string; title: string; shown: true }>;
  /**
   * Only when the person asks: save picture bytes you have, such as a picture an app step returned, as a new workspace file, and show it under your answer.
   * image is { data, mimeType } with base64 PNG, JPEG, WebP or GIF bytes (5 MiB at most) or a data:image base64 URL. Runs in Auto, asks in the asking modes, refused in Read only.
   * shown:false means the file was saved but the answer already shows four pictures.
   */
  saveImage(input: { title: string; image: { data: string; mimeType: string } | string }): Promise<{ outputId: string; title: string; mimeType: string; size: number; shown: boolean }>;
  /**
   * Make a new picture from a text description with an image model on one of the organization's gateways, save it as a workspace file and show it under your answer.
   * prompt describes the whole picture in detail; aspectRatio such as "16:9" (default "1:1"); model only when the person names one.
   * Runs in Auto, asks in the asking modes, refused in Read only. Each call is a paid model call: make one picture per request unless asked for more.
   */
  generateImage(input: { prompt: string; title: string; aspectRatio?: "1:1" | "2:3" | "3:2" | "3:4" | "4:3" | "4:5" | "5:4" | "9:16" | "16:9" | "21:9" }): Promise<{ outputId: string; title: string; mimeType: string; size: number; model?: string; shown: boolean }>;
  /**
   * Read an uploaded file's text in parts by its output ID. Use this for text, Markdown, JSON, code, CSV, spreadsheets, Word, PowerPoint and PDFs. Read-only.
   * Returns whole lines from startLine (default 1): at most lineCount lines and about 28,000 characters a call.
   * Continue with startLine: nextStartLine until it is null. A sheet row is one line that starts with its row number;
   * a PDF has a "## Page N" line before each page, and page is the page of startLine. readable: false comes with the reason, for example a scanned PDF.
   * A line too long for one call comes back cut, with nextStartChar set: read the rest of that line with
   * { startLine: endLine, startChar: nextStartChar } until nextStartChar is absent. startChar counts from 1 within startLine.
   */
  readFileText(input: { outputId: string; startLine?: number; lineCount?: number; startChar?: number; chatOnly?: boolean }): Promise<
    UploadedFileText & { outputId: string; title: string }>;
  /**
   * Find the lines of an uploaded file that contain some text, ignoring case, so you can read just that part. Read-only.
   * At most 100 matching lines a call, each shown as up to 240 characters around the match; when nextStartLine is set, search again from it.
   * In a PDF, page is the page the line is on.
   */
  searchFileText(input: { outputId: string; query: string; startLine?: number; chatOnly?: boolean }): Promise<
    | { readable: true; outputId: string; title: string; revision: number; format?: string; totalLines: number; matches: Array<{ line: number; text: string; page?: number }>; nextStartLine: number | null }
    | { readable: false; outputId: string; title: string; reason: string }>;
  /** Read and cite one passage at the revision you opened. Use the returned href beside the claim it supports. A chat upload requires chatOnly: true. Read-only. */
  readFileSource(input: { outputId: string; revision: number; locator: FileSourceLocator; chatOnly?: boolean }): Promise<
    | { readable: true; text: string; href: string; partial?: true }
    | { readable: false; reason: string }>;
  /** Create a new output. For a document, pass lookOutputId from documents.listSaved to write it in the company's look. Set asTaskResult only when the person asks to do the task on the focused Work page and deliver this document as its result. Accepting the card then hands it in for human review. */
  create(input: { title: string; content: OutputContent; lookOutputId?: string; asTaskResult?: boolean }): Promise<OutputDetail & { taskResult?: { workItemId: string }; taskResultWarning?: string }>;
  /** Replace the body. expectedRevision must equal the current revision (a staged file shows its staged revision). Applied at once in Auto, staged in the asking modes. */
  revise(input: { outputId: string; content: OutputContent; expectedRevision: number; note?: string }): Promise<OutputDetail>;
${OUTPUT_COMMENT_DECLARATIONS}
}`.trim(),
	apps: `
/** Apps installed in this workspace. Code edits preserve the manifest and resource grants. */
interface AppCode { id: string; name: string; revision: number; revisionId: string; manifest: Record<string, unknown>; files: Record<string, string>; proposalId?: string; sequence?: number; otherDraftCount?: number }
/** A function people use to save, change or delete something in the app. */
interface AppChange { name: string; description: string; effect: "write" | "destructive"; input: Record<string, unknown> }
interface Apps {
  /** Rename an app in this workspace without editing its code. */
  rename(input: { appId: string; name: string }): Promise<WorkspaceFileActionResult>;
  /** Archive an app in this workspace. Restorable. */
  archive(input: { appId: string }): Promise<WorkspaceFileActionResult>;
  /** Restore an archived app in this workspace. List with status "archived" to find it. */
  restore(input: { appId: string }): Promise<WorkspaceFileActionResult>;
  /** Register a new scheduled run. It stays off until a person switches it on in chat, Activity or Connections. Tell the person it is off. */
  registerSchedule(input: { appId: string; expectedRevisionId: string; schedule: { id: string; kind: "schedule"; cron: string; method: string; args?: unknown[] } }): Promise<{ gadgetId: string; triggerId: string; name: string; enabled: false; message: string }>;
  /** Workspace resources the saved gadget may use. Match each slot to resources.list(). */
  access(input: { appId: string }): Promise<Array<{ slot: string; operations: string[] }>>;
  /** Read this chat's draft or saved source, or an earlier revision. otherDraftCount counts pending changes made elsewhere; list them with waitingChanges. */
  getCode(input: { appId: string; revisionId?: string }): Promise<AppCode>;
  /** Saved versions of this app, newest first, each with a note saying what it changed. Read-only. */
  versions(input: { appId: string }): Promise<Array<{ revision: number; revisionId: string; current: boolean; savedAt: string; savedBy: "person" | "agent" | "automation"; note: string | null }>>;
  /** Read one file from this chat's pending draft, or committed code when there is no draft. */
  readFile(input: {appId:string; path:string}): Promise<{appId:string; path:string; revisionId:string; proposalId?:string; sequence?:number; otherDraftCount?:number; content:string}>;
  /** Case-sensitive literal search across this chat's app files. Returns up to 200 matching lines with excerpts. Pass nextOffset as offset to continue on unchanged files. */
  grep(input: {appId:string; query:string; offset?:number}): Promise<{revisionId:string; otherDraftCount?:number; matches:Array<{path:string; line:number; text:string}>; truncated:boolean; nextOffset:number|null}>;
  /** Stage one exact replacement; before must be nonempty and match exactly once. When the edit adds, renames or removes a function that saves, changes or deletes, pass operations with the app's full new list, as in create. Does not publish. */
  editFile(input: {appId:string; path:string; expectedRevisionId:string; proposalId?:string; expectedSequence?:number; before:string; after:string; operations?:AppChange[]}): Promise<AppCode>;
  /** Stage a new file or replace a file in full. Prefer editFile for small changes; operations works as in editFile. Does not publish. */
  writeFile(input: {appId:string; path:string; expectedRevisionId:string; proposalId?:string; expectedSequence?:number; content:string; operations?:AppChange[]}): Promise<AppCode>;
  /** Stage an earlier version's files as this chat's draft, replacing the whole file set and the operations that belong to it; settings and access stay as they are now. Publishing it saves a new version; history is kept. */
  restoreVersion(input: {appId:string; revisionId:string; expectedRevisionId:string; proposalId?:string; expectedSequence?:number}): Promise<AppCode>;
  /** Pending app changes made elsewhere: in another chat, a skill run, a coding agent, or by hand in Code. Omit appId to list every app in this workspace. edits shows what each change does (lines removed and added, against the version it started from); overlaps names files where a newer version edited the same lines, so taking it over needs those re-applied. Empty overlaps means it combines cleanly. Read-only. */
  waitingChanges(input?: {appId?:string}): Promise<Array<{appId:string; appName:string; proposalId:string; sequence:number; madeIn:"another chat"|"a skill run"|"a coding agent"|"Code"; status:"waiting"|"approved"; outOfDate:boolean; files:string[]; edits:Array<{path:string; removed:string[]; added:string[]}>; editsTruncated:boolean; overlaps:string[]; updatedAt:string}>>;
  /** Only when the person asks: move one waiting change into this chat's draft on the app's current version, then edit or publish it like any draft of this chat. Needs build access and no other draft of this app in this chat. Files both the change and the current version edited keep the current text; conflicts gives the three versions of each, so re-apply the change with editFile or writeFile. Never publishes. */
  takeOver(input: {appId:string; proposalId:string; expectedSequence:number}): Promise<AppCode & {proposalId:string; sequence:number; conflicts:Array<{path:string; original?:string; changed?:string; current?:string}>}>;
  /** Publish only this conversation's staged draft at the exact sequence last written. Auto runs for a person's own message within the workspace's configured limit; other modes wait for Accept and publish on the draft card. Read only refuses. After success, say plainly which app and changes you published and the new version. published:false means it waits for a person on its card, for the reason given; nothing failed. */
  publishDraft(input: {appId:string; proposalId:string; expectedSequence:number; rationale:string}): Promise<{id:string; name:string; revision:number; revisionId:string} | {published:false; reason:string}>;
  /** Only when the person asks: discard this chat's own unpublished draft of the app. Nothing is published; the app keeps its current version. Changes made elsewhere cannot be discarded here. */
  discardDraft(input: {appId:string; proposalId:string; expectedSequence:number}): Promise<{discarded:true}>;
  list(options?: { status?: "active" | "archived" }): Promise<Array<{ id: string; name: string; description: string | null; status: string; updatedAt: string }>>;
  /** The steps an app declares: name, what it does, its input shape, and whether it only reads ("read") or changes something ("write"). Call this before run. */
  operations(input: { appId: string }): Promise<{ appId: string; revisionId: string; operations: Array<{ name: string; description?: string; input: Record<string, unknown>; effect: "read" | "write"; outputSlot?: string }> }>;
  /**
   * Run one declared app step as the person who sent this message, with input matching that step's input shape.
   * When a person asks for something an app's steps do, use the step; never edit the app's files or Outputs by hand to imitate it.
   * A read step runs at once. A write step runs at once in Auto and asks the person in the other modes. Read only refuses it.
   * PNG, JPEG, WebP or GIF pictures in the result ({ type: "image", data, mimeType } or a data:image base64 URL, 512 KB each, four per answer) are shown to the person under your answer; do not repeat their data.
   */
  run(input: { appId: string; name: string; input?: Record<string, unknown> }): Promise<{ result: unknown }>;
  /**
   * Create a new app with its first revision. The name and files are checked first. Runs in Auto, asks in the two asking modes and is blocked in Read only.
   * files must hold "server.js" and "client.js"; "README.md" and more lowercase one-segment .js, .json or .txt files are optional.
   * The name must be new in this workspace.
   * reads lets the app read files of this workspace, read only: { budget: outputId } gives the file a lower snake_case name.
   * The person sees "May read: <file titles>" on the card. client.js then reads the file's current content each time it runs:
   *   const { settings } = await tedix.call("context");
   *   const sheet = settings.preview
   *     ? { kind: "sheet", columns: ["Item", "Cost"], rows: [["Example", 42]] }
   *     : await tedix.call("outputs.read", { slot: settings.reads.budget });
   * Before approval only the browser runs. When settings.preview is true, use invented example values that match the app's layout in place of file and server calls. Keep the browser files under 64 KiB for the preview.
   * operations names every function in server.js that people use to save, change or delete something: { name: "add", description: "Add a holiday request", effect: "write", input: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } }.
   * People see description in the app's Runs and Operations tabs, so write a short action in their words. Use effect "destructive" for deleting. Each of these functions takes one object that matches input. Leave out functions that only read.
   * To show a file's content, bind it with reads; do not copy its rows into the app. server.js cannot read files.
   */
  create(input: { name: string; description?: string; files: Record<string, string>; reads?: Record<string, string>; operations?: AppChange[] }): Promise<{ id: string; name: string; revision: number; revisionId: string }>;
  /**
   * Let an existing app read more files of this workspace, read only; same reads and client code as create.
   * Uses the same approval rule as create. It saves a new revision, so call it before editing the app's files or after publishing the draft.
   */
  allowRead(input: { appId: string; expectedRevisionId: string; reads: Record<string, string> }): Promise<{ id: string; name: string; revision: number; revisionId: string }>;${APP_ACTION_DECLARATIONS}
}`.trim(),
};
