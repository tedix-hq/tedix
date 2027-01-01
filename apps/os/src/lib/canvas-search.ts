import { OsOutputFolderPathSchema } from "@tedix/api-contract/schemas/os-output-folder";
import { optionalUuidSearchParam } from "@/lib/route-params";
import { parseCommentPassage, parseOutputPassage } from "./output-passage";
import { sheetSourceSearch } from "./sheet-source-link";
import { pdfPageFromSearch } from "./output-navigation";
import type { CarriedAnswerSearch } from "./carried-answer";
import { cardSourceSearch } from "./card-source-filter";
import { promptFromLink } from "./chat-links";
import { parseTediChatConversationId } from "./chat-tedi-conversations";

export type CanvasDocSelection =
	| { type: "gadget"; id: string }
	| { type: "output"; id: string; linkedGadgetId?: string };

export type CanvasWorkpieceSelection =
	| CanvasDocSelection
	| { type: "repository"; id: string; attemptId: string };

/** Views hosted by the panel beside a chat. */
export type SidePanelView = "browser" | "person-browser" | "side";

export function isSidePanelView(value: unknown): value is SidePanelView {
	return value === "browser" || value === "person-browser" || value === "side";
}

/**
 * Which pane shows: the chat, the open item, the Overview (`resources`),
 * Work, Agents, the live browser or the side chat in the side panel, or
 * `files`, a phone's list of files.
 */
export type CanvasMobilePane =
	| SidePanelView
	| "files"
	| "resources"
	| "work"
	| "agents"
	| "chat"
	| "workpiece";

/**
 * The open item's views: the item itself, Edit (an app's code and the drafts
 * waiting on it), History (an app's runs), Data (the records an app saved),
 * and two views reached from the workspace menu rather than a tab.
 */
export type CanvasWorkpieceMode =
	| "workpiece"
	| "edit"
	| "history"
	| "data"
	| "operations"
	| "connections"
	| "activity"
	| "change-records";

export type CanvasSearch = {
	/** The customer shown by a customer page app. */
	customer?: string;
	/** Durable Home conversation selected in the Workspace chat pane. */
	conversation?: string;
	/** Original chat upload and the sequence of the message that attached it. */
	chatFile?: string;
	sourceVersion?: number;
	sourceLocation?: string;
	chatApproval?: string;
	chatDetails?: true;
	workpiece?: string;
	passage?: string;
	/** The page the open PDF, or the chat upload in `chatFile`, starts at. */
	page?: number;
	/** The open tab set as doc keys, comma-joined; the selected one is `workpiece`. */
	workpieces?: string;
	view?: CanvasWorkpieceMode;
	pane?: CanvasMobilePane;
	folder?: string;
	/** The Work panel's view when it is not List, so a Timeline can be linked. */
	workView?: CanvasWorkView;
	/** The one linked project the Work panel shows. */
	workProject?: string;
	focus?: true;
	source?: string;
};

export type CanvasWorkView = "list" | "board" | "timeline";

const CANVAS_WORK_VIEWS = new Set<CanvasWorkView>([
	"list",
	"board",
	"timeline",
]);

const CANVAS_MOBILE_PANES = new Set<CanvasMobilePane>([
	"files",
	"resources",
	"work",
	"agents",
	"chat",
	"workpiece",
	"browser",
	"person-browser",
	"side",
]);

const CANVAS_WORKPIECE_MODES = new Set<CanvasWorkpieceMode>([
	"workpiece",
	"edit",
	"history",
	"data",
	"operations",
	"connections",
	"activity",
	"change-records",
]);

export function canvasWorkpieceModeFromSearch(
	value: unknown,
): CanvasWorkpieceMode | undefined {
	if (typeof value !== "string") return undefined;
	return enumSearchParam(value, CANVAS_WORKPIECE_MODES);
}

/** Stable workpiece URL identity; repository selections retain the exact Work and Attempt. */
export function canvasDocKey(doc: CanvasWorkpieceSelection): string {
	return doc.type === "repository"
		? `repository:${doc.id}:${doc.attemptId}`
		: `${doc.type}:${doc.id}`;
}

export function canvasDocFromSearch(
	value: unknown,
): CanvasWorkpieceSelection | null {
	if (typeof value !== "string") return null;
	const parts = value.split(":");
	if (parts.length === 3 && parts[0] === "repository") {
		const id = optionalUuidSearchParam(parts[1]);
		const attemptId = optionalUuidSearchParam(parts[2]);
		return id && attemptId ? { type: "repository", id, attemptId } : null;
	}
	const separator = value.indexOf(":");
	if (separator <= 0 || separator !== value.lastIndexOf(":")) return null;
	const type = value.slice(0, separator);
	const id = optionalUuidSearchParam(value.slice(separator + 1));
	if ((type !== "gadget" && type !== "output") || !id) return null;
	return { type, id };
}

function enumSearchParam<T extends string>(
	value: unknown,
	allowed: ReadonlySet<T>,
): T | undefined {
	return typeof value === "string" && allowed.has(value as T)
		? (value as T)
		: undefined;
}

/**
 * The Canvas URL accepts bounded navigation identifiers and card Source filters.
 * Editor content, chat text, and capability data never enter the address bar.
 */
/**
 * A URL can carry at most this many open tabs. Enough for any real comparison
 * set; small enough that a shared link stays a link rather than a payload.
 */
const CANVAS_MAX_URL_WORKPIECES = 6;

function canvasConversationFromSearch(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 96) return undefined;
	if (value === "home:main") return value;
	// Embedded conversations use UUIDs; retain their identity during host handoff.
	// This is URL validation only, not conversation access authorization.
	if (optionalUuidSearchParam(value)) return value;
	return /^home:os:[0-9a-f-]{1,64}$/i.test(value) ? value : undefined;
}

/**
 * Parse the open tab set from the `workpieces` search value. Per-element
 * validation on purpose: one stale or mangled entry in a shared link drops
 * THAT entry, not the whole set. Deduped by key, bounded, order preserved.
 */
export function canvasDocsFromSearch(
	value: unknown,
): CanvasWorkpieceSelection[] {
	if (typeof value !== "string" || value === "") return [];
	const seen = new Set<string>();
	const docs: CanvasWorkpieceSelection[] = [];
	for (const part of value.split(",")) {
		const doc = canvasDocFromSearch(part.trim());
		if (!doc) continue;
		const key = canvasDocKey(doc);
		if (seen.has(key)) continue;
		seen.add(key);
		docs.push(doc);
		if (docs.length >= CANVAS_MAX_URL_WORKPIECES) break;
	}
	return docs;
}

/**
 * Encode the open tab set for the URL. A single tab travels as `workpiece`
 * alone -- today's URLs stay byte-identical -- so `workpieces` appears only
 * when there is genuinely a set to share.
 */
export function canvasDocsSearchValue(
	docs: readonly CanvasWorkpieceSelection[],
): string | undefined {
	if (docs.length <= 1) return undefined;
	return docs
		.slice(0, CANVAS_MAX_URL_WORKPIECES)
		.map((doc) => canvasDocKey(doc))
		.join(",");
}

export type ChatSearch = CarriedAnswerSearch & {
	/** Durable Home conversation open on `/chat`; absent = the new-thread state. */
	conversation?: string;
	message?: string;
	correction?: string;
	correctionDraft?: string;
	workspace?: string;
	details?: string;
	branch?: string;
	draftSkill?: true;
	/** Recipient of a fresh chat opened from a Team profile. */
	tedi?: string;
	/** A teammate's handoff, quoted into a new chat from this tab's storage. */
	handoff?: string;
	/** A prompt link: a message written into a new chat and not sent. */
	prompt?: string;
};

/**
 * Kernel run and child-run ids are not always UUIDs (a delegated child run can
 * be `<uuid>:mcp:<slug>`), so execution selections accept a bounded id
 * alphabet instead; path separators and anything else stay out.
 */
const RUN_ID_SEARCH_PARAM = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,255}$/;

function optionalRunIdSearchParam(value: unknown): string | undefined {
	return typeof value === "string" &&
		RUN_ID_SEARCH_PARAM.test(value) &&
		!value.includes("..")
		? value
		: undefined;
}

function chatConversationFromSearch(value: unknown): string | undefined {
	return (
		canvasConversationFromSearch(value) ??
		(typeof value === "string" && parseTediChatConversationId(value)
			? value
			: undefined)
	);
}

/** Conversation and execution selections are bounded URL identifiers. */
export function validateChatSearch(
	search: Record<string, unknown>,
): ChatSearch {
	// A chat with a picked tedi lives in the person's private workspace.
	const conversation = chatConversationFromSearch(search.conversation);
	const prompt = promptFromLink(search.prompt);
	const from = conversation
		? undefined
		: chatConversationFromSearch(search.from);
	const answer = from ? optionalRunIdSearchParam(search.answer) : undefined;
	const recipient = answer
		? optionalRunIdSearchParam(search.recipient)
		: undefined;
	const handoff =
		!conversation && !answer
			? optionalRunIdSearchParam(search.handoff)
			: undefined;
	const details = optionalRunIdSearchParam(search.details);
	const workspace = optionalUuidSearchParam(search.workspace);
	const tedi =
		!conversation && !workspace && !answer && !prompt && !search.draftSkill
			? optionalUuidSearchParam(search.tedi)
			: undefined;
	const branch = details ? optionalRunIdSearchParam(search.branch) : undefined;
	const message = conversation
		? optionalRunIdSearchParam(search.message)
		: undefined;
	const correction = optionalUuidSearchParam(search.correction);
	const correctionDraft = message
		? optionalUuidSearchParam(search.correctionDraft)
		: undefined;
	return {
		...(conversation ? { conversation } : {}),
		...(message ? { message } : {}),
		...(correction ? { correction } : {}),
		...(correctionDraft ? { correctionDraft } : {}),
		...(workspace ? { workspace } : {}),
		...(details ? { details } : {}),
		...(branch ? { branch } : {}),
		...(from && answer ? { from, answer } : {}),
		...(recipient ? { recipient } : {}),
		...(handoff ? { handoff } : {}),
		...(tedi ? { tedi } : {}),
		...(!conversation && !answer && prompt ? { prompt } : {}),
		...(!conversation && !answer && search.draftSkill === true
			? { draftSkill: true }
			: {}),
	};
}

export function validateWorkspaceSearch(
	search: Record<string, unknown>,
): CanvasSearch {
	const conversation = canvasConversationFromSearch(search.conversation);
	const chatFile =
		typeof search.chatFile === "string" && search.chatFile.length <= 53
			? search.chatFile
			: "";
	const [resourceId, seq, extra] = chatFile.split(":");
	const validChatFile =
		optionalUuidSearchParam(conversation) &&
		optionalUuidSearchParam(resourceId) &&
		seq &&
		/^[1-9]\d*$/.test(seq) &&
		Number.isSafeInteger(Number(seq)) &&
		extra === undefined;
	const hasSource =
		validChatFile &&
		(search.sourceVersion !== undefined || search.sourceLocation !== undefined);
	const source = hasSource ? sheetSourceSearch(search) : undefined;
	const workpiece = canvasDocFromSearch(search.workpiece);
	const workpieces = canvasDocsFromSearch(search.workpieces);
	const page = pdfPageFromSearch(search.page);
	const pane = enumSearchParam(search.pane, CANVAS_MOBILE_PANES);
	const focus =
		search.focus === true || search.focus === "true" || search.focus === "1";
	return {
		conversation,
		...(validChatFile ? { chatFile } : {}),
		...(hasSource
			? source?.revision === 1 && source.locator
				? { sourceVersion: 1, sourceLocation: JSON.stringify(source.locator) }
				: { sourceVersion: 0 }
			: {}),
		chatApproval: conversation
			? optionalRunIdSearchParam(search.chatApproval)
			: undefined,
		...(conversation && search.chatDetails === true
			? { chatDetails: true }
			: {}),
		workpiece: workpiece ? canvasDocKey(workpiece) : undefined,
		// The customer a customer page app shows.
		...(workpiece?.type === "gadget" &&
		typeof search.customer === "string" &&
		search.customer.length <= 120
			? { customer: search.customer }
			: {}),
		...(workpiece &&
		typeof search.passage === "string" &&
		(parseOutputPassage(search.passage) || parseCommentPassage(search.passage))
			? { passage: search.passage }
			: {}),
		...(page && (workpiece || validChatFile) ? { page } : {}),
		workpieces: canvasDocsSearchValue(workpieces),
		view: canvasWorkpieceModeFromSearch(search.view),
		pane,
		...(pane === "files" && {
			folder: OsOutputFolderPathSchema.safeParse(search.folder).data,
		}),
		workView: enumSearchParam(search.workView, CANVAS_WORK_VIEWS),
		workProject: optionalUuidSearchParam(search.workProject),
		focus: focus ? true : undefined,
		...(cardSourceSearch(search.source)
			? { source: cardSourceSearch(search.source) }
			: {}),
	};
}

export function canvasModeIsValidForDoc(
	mode: CanvasWorkpieceMode,
	doc: CanvasWorkpieceSelection,
): boolean {
	if (doc.type === "repository") return mode === "workpiece";
	return (
		(mode !== "edit" &&
			mode !== "history" &&
			mode !== "data" &&
			mode !== "operations") ||
		doc.type === "gadget"
	);
}
