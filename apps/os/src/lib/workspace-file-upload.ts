import { asRecord } from "@tedix/api-contract/utils/is-record";
import { WORKSPACE_FILE_MAX_BYTES } from "@tedix/api-contract/schemas/workspace-files";
import { OS_API_URL, osApi } from "./api";
import { holdReload } from "./background-reload";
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

/** A long wait can outlive the upload's signed links. */
const outlived = (error: unknown) =>
	error instanceof Error && /^Upload (expired|failed \(4)/.test(error.message);

type UploadOptions = UploadConnection & {
	onProgress?: (percent: number) => void;
	/** All bytes arrived; the file is being saved. */
	onSaving?: () => void;
	chatOnly?: true;
	versionOfOutputId?: string;
};

/**
 * Upload the bytes and save them. A lost connection waits and goes on with the
 * same upload, so the file is saved once.
 */
async function sendFile<T>(
	workspaceId: string,
	file: File,
	options: UploadOptions,
	confirm: (sent: {
		resourceId: string;
		parts: { partNumber: number; etag: string }[];
	}) => Promise<T>,
): Promise<T> {
	const { signal, onProgress, chatOnly, versionOfOutputId } = options;
	signal?.throwIfAborted();
	if (file.size < 1) throw new Error("This file is empty.");
	if (file.size > WORKSPACE_FILE_MAX_BYTES)
		throw new Error("This file is too large. Choose a file up to 200 MiB.");
	let interrupted = false;
	const connection: UploadConnection = {
		signal,
		failWhenOffline: options.failWhenOffline,
		onWaiting: (waiting) => {
			interrupted = true;
			options.onWaiting?.(waiting);
		},
	};
	const attempt = async () => {
		const upload = await resumeOnReconnect(
			() =>
				osApi.osWorkspaces.resources.requestFileUpload({
					workspaceId,
					filename: file.name,
					mimeType: file.type || "application/octet-stream",
					size: file.size,
					...(chatOnly ? { chatOnly } : {}),
					...(versionOfOutputId ? { versionOfOutputId } : {}),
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
		return resumeOnReconnect(
			() =>
				confirmUpload(() => confirm({ resourceId: upload.resourceId, parts })),
			connection,
		);
	};
	const release = holdPageForUpload();
	try {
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
	return sendFile(workspaceId, file, { ...upload, onProgress }, (sent) =>
		osApi.osWorkspaces.resources.confirmFileUpload({
			workspaceId,
			...sent,
			...(document === undefined ? {} : { document }),
			...(folderPath ? { folderPath } : {}),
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
		(sent) =>
			osApi.osWorkspaces.resources.confirmChatFileUpload({
				workspaceId,
				...sent,
			}),
	);
}
