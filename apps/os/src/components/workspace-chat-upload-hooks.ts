import {
	WORKSPACE_CHAT_FILE_LIMIT,
	type OwnPlanMiss,
	type WorkspaceChatAttachmentInput,
} from "@tedix/api-contract/schemas/workspace-files";
import {
	createContext,
	useContext,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { errorMessage } from "@/lib/orpc-error";
import { uploadWorkspaceChatFile } from "@/lib/workspace-file-upload";

export interface WorkspaceChatComposerFile extends WorkspaceChatAttachmentInput {
	title: string;
	localFile?: File;
	mimeType?: string;
	ownPlanMisses?: OwnPlanMiss;
	/** Still only on this device: it is uploaded when the message is sent. */
	held?: true;
}

/** A message carries at most this many files. */
export const CHAT_FILE_LIMIT = WORKSPACE_CHAT_FILE_LIMIT;

export function attachmentLimitNotice(
	skipped: readonly string[],
	limit = CHAT_FILE_LIMIT,
) {
	return skipped.length
		? `You can attach up to ${limit} files. Not added: ${skipped.join(", ")}.`
		: null;
}

type DropReceiver = {
	onFiles: (files: File[]) => void;
	onError: (message: string) => void;
	/** Takes files that must stay on this device until the message is sent. */
	onAsk: (files: File[]) => void;
	/** How many more files the message can carry. */
	room: () => number;
};

export type DropTarget = Omit<DropReceiver, "onFiles" | "onError"> & {
	onDrop: (files: Promise<File[]>) => void;
};

export const DropContext = createContext<
	((target: DropTarget) => () => void) | null
>(null);

/** Sends files dropped on the chat panel to this composer; `null` declines them. */
export function useWorkspaceChatFileDrop(
	target: DropReceiver | null,
	scope: string | null,
) {
	const register = useContext(DropContext);
	const latest = useRef(target);
	latest.current = target;
	const [pendingDrops, setPendingDrops] = useState(0);
	const accepting = target !== null;
	useLayoutEffect(() => {
		if (!register || !accepting) return;
		let active = true;
		const unregister = register({
			onDrop: (files) => {
				setPendingDrops((count) => count + 1);
				void files
					.then(
						(picked) => {
							if (active) latest.current?.onFiles(picked);
						},
						(error: Error) => {
							if (active)
								latest.current?.onError(
									`${error.message} No files from this drop were added.`,
								);
						},
					)
					.finally(() => {
						if (active) setPendingDrops((count) => count - 1);
					});
			},
			onAsk: (files) => latest.current?.onAsk(files),
			room: () => latest.current?.room() ?? 0,
		});
		return () => {
			active = false;
			unregister();
			setPendingDrops(0);
		};
	}, [register, accepting, scope]);
	return pendingDrops > 0;
}

export type WorkspaceChatUpload = {
	id: number;
	name: string;
	progress: number;
	/** The connection went; the upload goes on by itself. */
	waiting?: boolean;
	error: string | null;
};

/** Uploads run a few at a time, so a hundred files do not start at once. */
const UPLOADS_AT_ONCE = 24;
let running = 0;
const waiting: (() => void)[] = [];
async function inTurn<T>(upload: () => Promise<T>): Promise<T> {
	if (running >= UPLOADS_AT_ONCE)
		await new Promise<void>((start) => waiting.push(start));
	else running++;
	try {
		return await upload();
	} finally {
		const next = waiting.shift();
		if (next) next();
		else running--;
	}
}

/**
 * Stages dropped or pasted files for the current chat and hands each upload
 * to `onAttached`. One file failing leaves the others alone.
 */
export function useWorkspaceChatUploads({
	workspaceId,
	attachedCount,
	onAttached,
}: {
	workspaceId: string;
	/** Files already on the message. */
	attachedCount: () => number;
	onAttached: (file: WorkspaceChatComposerFile) => void;
}) {
	const [uploads, setUploads] = useState<WorkspaceChatUpload[]>([]);
	const [notice, setNotice] = useState<string | null>(null);
	const latest = useRef({ attachedCount, onAttached });
	latest.current = { attachedCount, onAttached };
	const nextId = useRef(0);
	const generation = useRef(0);
	const inFlight = useRef(0);
	const cancels = useRef(new Map<number, AbortController>());
	const room = () =>
		Math.max(
			0,
			CHAT_FILE_LIMIT - latest.current.attachedCount() - inFlight.current,
		);
	const addFiles = (files: File[]) => {
		if (files.length === 0) return;
		const capacity = room();
		setNotice(
			attachmentLimitNotice(files.slice(capacity).map((file) => file.name)),
		);
		const run = generation.current;
		for (const file of files.slice(0, capacity)) {
			const id = ++nextId.current;
			inFlight.current += 1;
			const controller = new AbortController();
			const { signal } = controller;
			cancels.current.set(id, controller);
			setUploads((items) => [
				...items,
				{ id, name: file.name, progress: 0, error: null },
			]);
			const patch = (change: Partial<WorkspaceChatUpload>) => {
				if (generation.current !== run) return;
				setUploads((items) =>
					items.map((item) => (item.id === id ? { ...item, ...change } : item)),
				);
			};
			void inTurn(() => {
				signal.throwIfAborted();
				return uploadWorkspaceChatFile(
					workspaceId,
					file,
					(progress) => patch({ progress }),
					{ signal, onWaiting: (waiting) => patch({ waiting }) },
				);
			})
				.then((result) => {
					if (generation.current !== run || signal.aborted) return;
					setUploads((items) => items.filter((item) => item.id !== id));
					latest.current.onAttached({
						outputId: result.resourceId,
						title: result.filename,
						chatOnly: true,
						localFile: file,
						mimeType: result.mimeType,
						ownPlanMisses: result.ownPlanMisses,
					});
				})
				.catch((error: unknown) =>
					patch({ error: errorMessage(error, "File upload failed.") }),
				)
				.finally(() => {
					cancels.current.delete(id);
					if (generation.current === run) inFlight.current -= 1;
				});
		}
	};
	return {
		uploads,
		notice,
		setNotice,
		/** A file is still on its way; sending now would leave it behind. */
		busy: uploads.some((item) => item.error === null),
		room,
		addFiles,
		/** Takes a file off the message; one still uploading is not attached when it lands. */
		remove: (id: number) => {
			cancels.current.get(id)?.abort();
			setUploads((items) => items.filter((item) => item.id !== id));
		},
		/** Forgets every upload, for a switch to another conversation. */
		clear: () => {
			generation.current += 1;
			for (const controller of cancels.current.values()) controller.abort();
			inFlight.current = 0;
			setUploads([]);
			setNotice(null);
		},
	};
}
