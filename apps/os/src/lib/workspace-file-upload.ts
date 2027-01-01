import { asRecord } from "@tedix/api-contract/utils/is-record";
import { WORKSPACE_FILE_MAX_BYTES } from "@tedix/api-contract/schemas/workspace-files";
import { OS_API_URL, osApi } from "./api";
import { holdReload } from "./background-reload";
import { googleShortcutProblem } from "./cloud-shortcut-file";
import { isConnectionError } from "./orpc-error";

/**
 * Part URLs are signed capabilities minted on the API origin, which some
 * networks cannot resolve while the OS origin stays reachable. When the OS
 * client reaches the API same-origin through its `/api` proxy, send the bytes
 * through it too; the proxy forwards the capability untouched and apps/api
 * verifies it exactly as it does a direct PUT.
 */
function partUploadUrl(partUrl: string): string {
	const url = new URL(partUrl, window.location.origin);
	const api = new URL(OS_API_URL, window.location.origin);
	if (api.origin !== window.location.origin) return partUrl;
	const path = url.pathname.startsWith("/api/")
		? url.pathname
		: `${api.pathname.replace(/\/+$/, "")}${url.pathname}`;
	return `${window.location.origin}${path}${url.search}`;
}

/** What a row or button says while an upload waits to go on. */
export const WAITING_FOR_CONNECTION = "Waiting for connection…";
/** Between tries while the browser still reports a connection; the last repeats. */
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

export type UploadConnection = {
	/** Cancels the upload, also while it waits for the connection. */
	signal?: AbortSignal;
	/** The connection went (`true`), or it is being tried again (`false`). */
	onWaiting?: (waiting: boolean) => void;
	/** For a caller that handles a lost connection itself. */
	failWhenOffline?: true;
};

let holding = 0;
function askFirst(event: BeforeUnloadEvent) {
	// The Mac app closes without asking: a question there would hold up a quit.
	if (!navigator.userAgent.includes("TedixDesktop/")) event.preventDefault();
}

/**
 * Keep the page while it holds a file that is not uploaded yet: no silent
 * reload, and closing it asks first. Returns the release.
 */
export function holdPageForUpload(): () => void {
	const release = holdReload();
	if (!holding++) window.addEventListener("beforeunload", askFirst);
	return () => {
		release();
		if (!--holding) window.removeEventListener("beforeunload", askFirst);
	};
}

/** Resolves when it is worth trying again; offline, only once back online. */
function connectionReturns(delayMs: number, signal?: AbortSignal) {
	return new Promise<void>((resolve, reject) => {
		const done = () => {
			clearTimeout(timer);
			window.removeEventListener("online", again);
			signal?.removeEventListener("abort", cancelled);
		};
		const again = () => {
			done();
			resolve();
		};
		const cancelled = () => {
			done();
			reject(signal!.reason);
		};
		const timer = navigator.onLine ? setTimeout(again, delayMs) : undefined;
		window.addEventListener("online", again);
		signal?.addEventListener("abort", cancelled);
		if (signal?.aborted) cancelled();
	});
}

/**
 * Run `step` until it gets an answer. Only a lost connection is tried again,
 * so `step` has to be safe to repeat.
 */
export async function resumeOnReconnect<T>(
	step: () => Promise<T>,
	{ signal, onWaiting, failWhenOffline }: UploadConnection = {},
): Promise<T> {
	for (let tries = 0; ; tries++) {
		try {
			return await step();
		} catch (error) {
			if (failWhenOffline || signal?.aborted || !isConnectionError(error))
				throw error;
			onWaiting?.(true);
			await connectionReturns(
				RETRY_MS[Math.min(tries, RETRY_MS.length - 1)]!,
				signal,
			);
			onWaiting?.(false);
		}
	}
}

/** A connection lost halfway through an answer is still a lost connection. */
async function readReceipt(response: Response) {
	try {
		return asRecord(await response.json());
	} catch (error) {
		if (error instanceof TypeError) throw new TypeError("Failed to fetch");
		throw error;
	}
}

async function confirmUpload<T>(confirm: () => Promise<T>): Promise<T> {
	// Confirming the same upload again returns the file already saved, so a
	// busy server is retried here instead of the person uploading a copy.
	for (const delayMs of [1_000, 3_000]) {
		try {
			return await confirm();
		} catch (error) {
			const failure = error as { status?: unknown; code?: unknown } | null;
			if (failure?.status !== 503 && failure?.code !== "SERVICE_UNAVAILABLE")
				throw error;
			await new Promise((resolve) => setTimeout(resolve, delayMs));
		}
	}
	return confirm();
}

/**
 * An upload whose save got no answer may already be a file. It is remembered
 * for this tab, so choosing the same file again saves that upload instead of
 * starting a second one. Once a save is answered it is forgotten, and the same
 * file can be uploaded again on purpose.
 */
export type SentUpload = {
	resourceId: string;
	parts: { partNumber: number; etag: string }[];
};
const UNANSWERED = "tedix:unanswered-upload:";
const saving = new Set<string>();

function unanswered(key: string): SentUpload | undefined {
	try {
		const kept = sessionStorage.getItem(UNANSWERED + key);
		return kept ? (JSON.parse(kept) as SentUpload) : undefined;
	} catch {
		return undefined;
	}
}

function keep(key: string, sent: SentUpload | undefined) {
	try {
		if (sent) sessionStorage.setItem(UNANSWERED + key, JSON.stringify(sent));
		else sessionStorage.removeItem(UNANSWERED + key);
	} catch {
		// Without storage a repeated choice starts a new upload.
	}
}

/** One choice of a file and where it goes. */
function uploadKey(
	workspaceId: string,
	file: File,
	{ chatOnly, versionOfOutputId }: UploadOptions,
	saveAs: unknown,
) {
	return JSON.stringify([
		workspaceId,
		file.name,
		file.size,
		file.lastModified,
		chatOnly,
		versionOfOutputId,
		saveAs,
	]);
}

/**
 * Whether saving this file as a new workspace file got no answer. A file of
 * its name may then be its own, so choosing it again is not asked about one.
 */
export function uploadUnanswered(
	workspaceId: string,
	file: File,
	folderPath?: string,
) {
	return !!unanswered(uploadKey(workspaceId, file, {}, [true, folderPath]));
}

/** The server said no to this upload, so nothing of it will become a file. */
function refused(error: unknown): boolean {
	const status = (error as { status?: unknown } | null)?.status;
	return status === 400 || status === 404;
}

/** A long wait can outlive the upload's signed links. */
const outlived = (error: unknown) =>
	error instanceof Error && /^Upload (expired|failed \(4)/.test(error.message);

type UploadOptions = UploadConnection & {
	onProgress?: (percent: number) => void;
	/** All bytes arrived; the file is being saved. */
	onSaving?: () => void;
	/** The upload to confirm, for a caller that keeps it across reloads. */
	onSent?: (sent: SentUpload) => Promise<void>;
	chatOnly?: true;
	versionOfOutputId?: string;
};

type FileToSend = { filename: string; mimeType: string; size: number };
type UploadTicket = Pick<
	Awaited<ReturnType<typeof osApi.osWorkspaces.resources.requestFileUpload>>,
	"resourceId" | "partSize" | "parts"
>;

export const isWorkspaceZip = (filename: string) => /\.zip$/i.test(filename);

/** Why this file can never be uploaded, however often someone tries. */
export function uploadProblem(file: File): string | undefined {
	const shortcut = googleShortcutProblem(file.name);
	if (shortcut) return shortcut;
	if (file.size < 1) return "This file is empty.";
	if (file.size > WORKSPACE_FILE_MAX_BYTES)
		return "This file is too large. Choose a file up to 200 MiB.";
	return undefined;
}

/**
 * Upload the bytes and save them. A lost connection waits and goes on with the
 * same upload, so the file is saved once.
 */
async function sendFile<T>(
	/** The workspace or task that gets the file. */
	workspaceId: string,
	file: File,
	options: UploadOptions,
	/** What else makes this save differ, such as the folder it goes to. */
	saveAs: unknown,
	confirm: (sent: SentUpload) => Promise<T>,
	request: (file: FileToSend) => Promise<UploadTicket> = (metadata) =>
		osApi.osWorkspaces.resources.requestFileUpload({
			workspaceId,
			...metadata,
			...(options.chatOnly ? { chatOnly: options.chatOnly } : {}),
			...(options.versionOfOutputId
				? { versionOfOutputId: options.versionOfOutputId }
				: {}),
		}),
): Promise<T> {
	const { signal, onProgress } = options;
	signal?.throwIfAborted();
	const problem = uploadProblem(file);
	if (problem) throw new Error(problem);
	let interrupted = false;
	const connection: UploadConnection = {
		signal,
		failWhenOffline: options.failWhenOffline,
		onWaiting: (waiting) => {
			interrupted = true;
			options.onWaiting?.(waiting);
		},
	};
	const key = uploadKey(workspaceId, file, options, saveAs);
	const save = async (sent: SentUpload) => {
		// Kept before asking, so a reload while waiting still knows it.
		keep(key, sent);
		saving.add(key);
		try {
			await options.onSent?.(sent);
			const saved = await resumeOnReconnect(
				() => confirmUpload(() => confirm(sent)),
				connection,
			);
			keep(key, undefined);
			return saved;
		} catch (error) {
			if (refused(error)) keep(key, undefined);
			throw error;
		} finally {
			saving.delete(key);
		}
	};
	const attempt = async () => {
		const upload = await resumeOnReconnect(
			() =>
				request({
					filename: file.name,
					mimeType: file.type || "application/octet-stream",
					size: file.size,
				}),
			connection,
		);
		const parts: { partNumber: number; etag: string }[] = [];
		for (const part of upload.parts) {
			const offset = (part.partNumber - 1) * upload.partSize;
			const saved = await resumeOnReconnect(async () => {
				const response = await fetch(partUploadUrl(part.url), {
					method: "PUT",
					body: file.slice(offset, offset + part.size),
					credentials: "omit",
					headers: { "Content-Type": "application/octet-stream" },
					signal,
				});
				if (!response.ok)
					throw new Error(
						`Upload failed (${response.status}). Choose the file again to retry.`,
					);
				return readReceipt(response);
			}, connection);
			if (
				typeof saved?.partNumber !== "number" ||
				typeof saved.etag !== "string"
			)
				throw new Error("Upload failed. Choose the file again to retry.");
			parts.push({ partNumber: saved.partNumber, etag: saved.etag });
			onProgress?.(Math.round(((offset + part.size) / file.size) * 100));
		}
		signal?.throwIfAborted();
		options.onSaving?.();
		return save({ resourceId: upload.resourceId, parts });
	};
	const release = holdPageForUpload();
	try {
		// Two identical files sent side by side are two files on purpose.
		const earlier = saving.has(key) ? undefined : unanswered(key);
		if (earlier) {
			options.onSaving?.();
			try {
				return await save(earlier);
			} catch (error) {
				if (!refused(error)) throw error;
			}
		}
		return await attempt();
	} catch (error) {
		// A file already saved is returned however old its upload is, so
		// starting over after a refusal cannot make a second copy.
		if (!interrupted || !outlived(error)) throw error;
		return await attempt();
	} finally {
		release();
	}
}

export async function uploadWorkspaceFile(
	workspaceId: string,
	file: File,
	onProgress?: (percent: number) => void,
	options?: UploadConnection & {
		document?: boolean;
		folderPath?: string;
		versionOfOutputId?: string;
		onSaving?: () => void;
	},
) {
	const { document, folderPath, ...upload } = options ?? {};
	return sendFile(
		workspaceId,
		file,
		{ ...upload, onProgress },
		[document, folderPath],
		(sent) =>
			osApi.osWorkspaces.resources.confirmFileUpload({
				workspaceId,
				...sent,
				...(document === undefined ? {} : { document }),
				...(folderPath ? { folderPath } : {}),
			}),
	);
}

export async function uploadWorkspaceAppPhoto(
	scope: {
		workspaceId: string;
		gadgetId: string;
		revisionId: string;
	},
	file: File,
	readSession: () => Promise<string>,
) {
	const { revisionId, ...opened } = scope;
	return sendFile(
		opened.workspaceId,
		file,
		{ failWhenOffline: true },
		["app-photo", opened.gadgetId, revisionId],
		async (sent) =>
			osApi.osWorkspaces.resources.confirmAppPhotoUpload({
				...opened,
				session: await readSession(),
				...sent,
			}),
		async (metadata) =>
			osApi.osWorkspaces.resources.requestAppPhotoUpload({
				...opened,
				session: await readSession(),
				...metadata,
			}),
	);
}

export async function uploadWorkspaceChatFile(
	workspaceId: string,
	file: File,
	onProgress?: (percent: number) => void,
	options?: UploadConnection,
) {
	return sendFile(
		workspaceId,
		file,
		{ ...options, onProgress, chatOnly: true },
		undefined,
		(sent) =>
			osApi.osWorkspaces.resources.confirmChatFileUpload({
				workspaceId,
				...sent,
			}),
	);
}

/** Add a file to a task. Whoever can open the task can open it. */
export async function uploadTaskFile(
	workItemId: string,
	file: File,
	onProgress?: (percent: number) => void,
	options?: UploadConnection & Pick<UploadOptions, "onSent">,
) {
	return sendFile(
		workItemId,
		file,
		{ ...options, onProgress },
		"task",
		({ resourceId, parts }) =>
			osApi.workItems.confirmTaskFileUpload({
				workItemId,
				fileId: resourceId,
				parts,
			}),
		async (metadata) => {
			const { fileId, ...upload } = await osApi.workItems.requestTaskFileUpload(
				{ workItemId, ...metadata },
			);
			return { resourceId: fileId, ...upload };
		},
	);
}
