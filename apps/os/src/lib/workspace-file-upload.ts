import { asRecord } from "@tedix/api-contract/utils/is-record";
import { WORKSPACE_FILE_MAX_BYTES } from "@tedix/api-contract/schemas/workspace-files";
import { OS_API_URL, osApi } from "./api";
import { holdReload } from "./background-reload";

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

/** A file whose bytes arrived; saving it again returns the same file. */
export type SentWorkspaceFile = {
	resourceId: string;
	parts: { partNumber: number; etag: string }[];
};

async function uploadParts(
	workspaceId: string,
	file: File,
	onProgress?: (percent: number) => void,
	chatOnly?: true,
	signal?: AbortSignal,
	versionOfOutputId?: string,
) {
	const release = holdReload();
	try {
		return await sendParts(
			workspaceId,
			file,
			onProgress,
			chatOnly,
			signal,
			versionOfOutputId,
		);
	} finally {
		release();
	}
}

async function sendParts(
	workspaceId: string,
	file: File,
	onProgress?: (percent: number) => void,
	chatOnly?: true,
	signal?: AbortSignal,
	versionOfOutputId?: string,
) {
	signal?.throwIfAborted();
	if (file.size < 1 || file.size > WORKSPACE_FILE_MAX_BYTES)
		throw new Error("Choose a file between 1 byte and 200 MiB.");
	const mimeType = file.type || "application/octet-stream";
	const upload = await osApi.osWorkspaces.resources.requestFileUpload({
		workspaceId,
		filename: file.name,
		mimeType,
		size: file.size,
		...(chatOnly ? { chatOnly } : {}),
		...(versionOfOutputId ? { versionOfOutputId } : {}),
	});
	const parts: { partNumber: number; etag: string }[] = [];
	for (const part of upload.parts) {
		const offset = (part.partNumber - 1) * upload.partSize;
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
		const saved = asRecord(await response.json());
		if (typeof saved?.partNumber !== "number" || typeof saved.etag !== "string")
			throw new Error("Upload failed. Choose the file again to retry.");
		parts.push({ partNumber: saved.partNumber, etag: saved.etag });
		onProgress?.(Math.round(((offset + part.size) / file.size) * 100));
	}
	return { resourceId: upload.resourceId, parts };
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

export async function uploadWorkspaceFile(
	workspaceId: string,
	file: File,
	onProgress?: (percent: number) => void,
	options?: {
		document?: boolean;
		folderPath?: string;
		versionOfOutputId?: string;
		signal?: AbortSignal;
		onSaving?: (sent: SentWorkspaceFile) => void;
		/** From an earlier try whose last answer was lost: only save it again. */
		sent?: SentWorkspaceFile;
	},
) {
	const sent =
		options?.sent ??
		(await uploadParts(
			workspaceId,
			file,
			onProgress,
			undefined,
			options?.signal,
			options?.versionOfOutputId,
		));
	const { resourceId, parts } = sent;
	options?.signal?.throwIfAborted();
	options?.onSaving?.(sent);
	return confirmUpload(() =>
		osApi.osWorkspaces.resources.confirmFileUpload({
			workspaceId,
			resourceId,
			parts,
			...(options?.document === undefined
				? {}
				: { document: options.document }),
			...(options?.folderPath ? { folderPath: options.folderPath } : {}),
		}),
	);
}

export async function uploadWorkspaceChatFile(
	workspaceId: string,
	file: File,
	onProgress?: (percent: number) => void,
) {
	const { resourceId, parts } = await uploadParts(
		workspaceId,
		file,
		onProgress,
		true,
	);
	return confirmUpload(() =>
		osApi.osWorkspaces.resources.confirmChatFileUpload({
			workspaceId,
			resourceId,
			parts,
		}),
	);
}
