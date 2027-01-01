import { workExecutorReference } from "@tedix/api-contract/schemas/work-execution";
import { germanCopy } from "@/shared/os-copy-de";
import { osApi } from "./api";
import { errorMessage, isUnavailableRead } from "./orpc-error";
import { type SentUpload, uploadTaskFile } from "./workspace-file-upload";

/**
 * Photo tasks waiting on this device. A capture is written here before it is
 * sent and removed once the task holds the photo, so a lost connection or a
 * closed tab loses nothing.
 */
export interface Capture {
	/** Also the create's idempotency key: however often it is sent, one task. */
	id: string;
	orgId: string;
	accountId: string;
	createdAt: number;
	sentence: string;
	title: string;
	workspaceId?: string;
	/** Another member who answers for the task; the sender when absent. */
	ownerId?: string;
	/** Without location data, unless the person kept it. */
	photo: Blob;
	filename: string;
	keepLocation: boolean;
	/** Set once the task exists. */
	workItemId?: string;
	/** Set once the photo's bytes arrived, so a retry saves the same file. */
	upload?: SentUpload;
	/** Why the server refused it; the person decides what happens next. */
	error?: string;
}

export type CaptureScope = Pick<Capture, "orgId" | "accountId">;

const DATABASE = "tedix-captures";
const STORE = "captures";
export const CAPTURES_CHANGED = "tedix:captures";
export const CAPTURE_SAVED_TOAST = "capture-saved";

async function withStore<T>(
	mode: IDBTransactionMode,
	run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
	const database = await new Promise<IDBDatabase>((resolve, reject) => {
		const open = indexedDB.open(DATABASE, 1);
		open.onupgradeneeded = () =>
			open.result.createObjectStore(STORE, { keyPath: "id" });
		open.onsuccess = () => resolve(open.result);
		open.onerror = () => reject(open.error);
	});
	try {
		return await new Promise<T>((resolve, reject) => {
			const transaction = database.transaction(STORE, mode);
			const request = run(transaction.objectStore(STORE));
			transaction.oncomplete = () => resolve(request.result);
			transaction.onabort = () => reject(transaction.error);
		});
	} finally {
		database.close();
	}
}

const changed = () => window.dispatchEvent(new Event(CAPTURES_CHANGED));

export async function saveCapture(capture: Capture) {
	await withStore("readwrite", (store) => store.put(capture));
	changed();
}

export async function removeCapture(id: string) {
	await withStore("readwrite", (store) => store.delete(id));
	changed();
}

export async function listCaptures({ orgId, accountId }: CaptureScope) {
	const all = await withStore<Capture[]>("readonly", (store) => store.getAll());
	return all
		.filter((row) => row.orgId === orgId && row.accountId === accountId)
		.sort((a, b) => a.createdAt - b.createdAt);
}

/** The person deletes one; waits for a send in progress, which saves it. */
export const discardCapture = (id: string) => alone(() => removeCapture(id));

/** Signing out takes what is kept on this device with it. */
export async function clearCaptures() {
	try {
		await withStore("readwrite", (store) => store.clear());
		changed();
	} catch {
		// Storage can be disabled on this device.
	}
}

async function attachPhoto(capture: Capture, workItemId: string) {
	if (capture.upload) {
		try {
			// Confirming an upload twice returns the file already saved.
			await osApi.workItems.confirmTaskFileUpload({
				workItemId,
				fileId: capture.upload.resourceId,
				parts: capture.upload.parts,
			});
			return;
		} catch (error) {
			const status = (error as { status?: unknown }).status;
			// Only an upload the server no longer holds is sent again.
			if (status !== 400 && status !== 404) throw error;
		}
	}
	await uploadTaskFile(
		workItemId,
		new File([capture.photo], capture.filename, {
			type: capture.photo.type,
			lastModified: capture.createdAt,
		}),
		undefined,
		{
			failWhenOffline: true,
			onSent: (upload) => saveCapture({ ...capture, workItemId, upload }),
		},
	);
}

async function send(capture: Capture): Promise<string> {
	let workItemId = capture.workItemId;
	if (!workItemId) {
		const sentence = capture.sentence.trim();
		const created = await osApi.workItems.create({
			idempotencyKey: capture.id,
			title: capture.title,
			...(sentence && sentence !== capture.title
				? { description: sentence }
				: {}),
			...(capture.workspaceId
				? { workspaceId: capture.workspaceId }
				: { workClass: "maintenance" as const }),
			...(capture.ownerId
				? {
						accountableOwnerType: "user" as const,
						accountableOwnerId: capture.ownerId,
						executorReference: workExecutorReference("human"),
					}
				: {}),
		});
		workItemId = created.id;
		await saveCapture({ ...capture, workItemId });
	}
	await attachPhoto({ ...capture, workItemId }, workItemId);
	await removeCapture(capture.id);
	return workItemId;
}

/** A failure that says nothing about the capture itself: send it later. */
function tryLater(error: unknown) {
	const status = Number((error as { status?: unknown } | null)?.status);
	return (
		!navigator.onLine ||
		isUnavailableRead(error) ||
		status === 401 ||
		status === 429 ||
		status >= 500
	);
}

let queue: Promise<unknown> = Promise.resolve();
/** One sender at a time, across tabs where the browser can tell. */
function alone<T>(run: () => Promise<T>): Promise<T> {
	if (navigator.locks) return navigator.locks.request(DATABASE, run);
	const next = queue.then(run, run);
	queue = next.catch(() => undefined);
	return next;
}

/** Sends what waits for this account and returns the tasks that now exist. */
export function sendCaptures(scope: CaptureScope) {
	return alone(async () => {
		const sent: { captureId: string; workItemId: string }[] = [];
		if (!navigator.onLine) return sent;
		for (const capture of await listCaptures(scope)) {
			if (capture.error) continue;
			try {
				sent.push({ captureId: capture.id, workItemId: await send(capture) });
			} catch (error) {
				if (tryLater(error)) break;
				// Read again: the task may have been saved before this failed.
				const latest = (await listCaptures(scope)).find(
					(row) => row.id === capture.id,
				);
				if (latest)
					await saveCapture({
						...latest,
						error: errorMessage(
							error,
							germanCopy(
								"The task could not be sent.",
								"Die Aufgabe konnte nicht gesendet werden.",
							),
						),
					});
			}
		}
		return sent;
	});
}
