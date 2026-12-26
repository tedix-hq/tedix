/** Reads an export and imports the chosen conversations, one after the other. */
import type { QueryClient } from "@tanstack/react-query";
import type {
	ChatImportBatch,
	ChatImportOutcome,
} from "@/components/chat-import-batch";
import type {
	ChatExportRequest,
	ChatExportResponse,
	ChatExportResult,
	ChatExportRow,
} from "./chat-export-reader";
import {
	type ChatImportPreview,
	previewChatImport,
	saveChosenConversation,
} from "./chat-import-save";
import { getChatImport, setChatImport } from "./chat-import-store";
import { errorMessage, isConflictError } from "./orpc-error";
import { osQuery } from "./os-query-options";

/** Conversations read and looked up while an earlier one is being saved. */
const IMPORT_READ_AHEAD = 4;

/** The file's content cannot be imported, however often it is read. */
class UnreadableExport extends Error {}

export async function readExport(
	request: ChatExportRequest,
	signal: AbortSignal,
): Promise<ChatExportResult> {
	const worker = new Worker(
		new URL("./chat-export.worker.ts", import.meta.url),
		{
			type: "module",
		},
	);
	try {
		return await new Promise((resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), {
				once: true,
			});
			worker.onmessage = ({ data }: MessageEvent<ChatExportResponse>) => {
				if ("error" in data) reject(new UnreadableExport(data.error));
				else resolve(data);
			};
			worker.onerror = () =>
				reject(
					new Error(
						"The browser could not read this export. Try reloading or choose a smaller conversations JSON file from the export.",
					),
				);
			worker.postMessage(request);
		});
	} finally {
		worker.terminate();
	}
}

/** A conversation that failed halfway continues with the same chat. */
const unfinished = new WeakMap<Blob, Map<number, ChatImportPreview>>();

/** Reads one conversation and looks up its earlier import. Saves nothing. */
async function prepareRow(
	file: Blob,
	row: ChatExportRow,
): Promise<ChatImportPreview> {
	const kept = unfinished.get(file)?.get(row.start);
	if (kept) return kept;
	const result = await readExport(
		{ file, range: row },
		new AbortController().signal,
	);
	if (!("transcripts" in result))
		throw new Error("The conversation could not be read.");
	return previewChatImport(result.transcripts, result.oneChat);
}

async function importRow(
	file: Blob,
	row: ChatExportRow,
	prepared: Promise<ChatImportPreview>,
): Promise<ChatImportOutcome> {
	const kept = unfinished.get(file) ?? new Map<number, ChatImportPreview>();
	unfinished.set(file, kept);
	let next: ChatImportPreview | undefined;
	try {
		next = await prepared;
		const saved = await saveChosenConversation(next);
		kept.delete(row.start);
		return saved;
	} catch (error) {
		// After a conflict the chat has to be compared with the file again.
		if (next && !isConflictError(error)) kept.set(row.start, next);
		else kept.delete(row.start);
		return {
			status: "failed",
			reason: errorMessage(error, "The conversation could not be imported."),
			...(error instanceof UnreadableExport ? { final: true as const } : {}),
		};
	}
}

let stopRequested = false;

export function stopChatImport() {
	stopRequested = true;
}

/** Imports `rows` one by one; `kept` are results a second try leaves alone. */
export async function importChatRows(
	queryClient: QueryClient,
	rows: ChatExportRow[],
	kept: ChatImportBatch | null = null,
) {
	const { chatExport, batch } = getChatImport();
	if (!chatExport || !rows.length || batch?.running) return;
	stopRequested = false;
	const all = kept?.rows ?? rows;
	const outcomes = new Map(kept?.outcomes);
	for (const { start } of rows) outcomes.delete(start);
	const show = (running: boolean, stopped?: ChatImportBatch["stopped"]) =>
		setChatImport({
			batch: { rows: all, outcomes: new Map(outcomes), running, stopped },
		});
	// The store forgets the file when another account takes over the tab.
	const forgotten = () => getChatImport().chatExport !== chatExport;
	show(true);
	let stopped: ChatImportBatch["stopped"];
	let failedInARow = 0;
	// Oldest first, so the chat list ends up in the order of the export.
	// They are saved one after the other. Reading and looking up the next few
	// meanwhile takes about half the wait away without changing that order.
	const queue = rows.toReversed();
	const prepared = new Map<number, Promise<ChatImportPreview>>();
	for (const [index, row] of queue.entries()) {
		if (stopRequested) {
			stopped = "person";
			break;
		}
		for (const ahead of queue.slice(index, index + IMPORT_READ_AHEAD)) {
			if (prepared.has(ahead.start)) continue;
			const reading = prepareRow(chatExport.file, ahead);
			reading.catch(() => {});
			prepared.set(ahead.start, reading);
		}
		const outcome = await importRow(
			chatExport.file,
			row,
			prepared.get(row.start)!,
		);
		if (forgotten()) return;
		prepared.delete(row.start);
		const failed = outcome.status === "failed" && !outcome.final;
		// Without a connection every further conversation would fail at once.
		if (failed && !navigator.onLine) {
			stopped = "connection";
			break;
		}
		outcomes.set(row.start, outcome);
		show(true);
		failedInARow = failed ? failedInARow + 1 : 0;
		if (failedInARow === 3) {
			stopped = "failures";
			break;
		}
	}
	setChatImport({
		done: new Map([...getChatImport().done, ...outcomes]),
		picked: new Set(),
	});
	show(false, stopped);
	void queryClient.invalidateQueries({
		queryKey: osQuery.osWorkspaces.workspaces.personal.key(),
	});
}
