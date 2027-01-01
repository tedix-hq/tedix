import type { OsWorkspaceEventKind } from "@tedix/api-contract/schemas/os-collaborators";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useState } from "react";
import { osWorkspaceEventStream } from "@/lib/api";
import { readEventStream, waitToReconnect } from "@/lib/event-stream";
import { subscribeLiveChanges } from "@/lib/live-changes";
import { reconcileLiveWorkspace } from "@/lib/live-workspace-projection";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { isWorkspaceAccessDenied } from "@/lib/workspace-verification";

const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 15_000;
/** A stream that ends sooner than this is failing: keep backing off. */
const SETTLED_STREAM_MS = 30_000;
/** Saves by several people come in bursts; read the files once per burst. */
const FILES_GAP_MS = 3_000;

/** The server drops events after a day; past this, a hidden tab reads everything again. */
const EVENTS_KEPT_MS = 12 * 60 * 60_000;

const WorkspaceEventStreamOpenContext = createContext(false);
export const WorkspaceEventStreamProvider =
	WorkspaceEventStreamOpenContext.Provider;

/** True while this workspace's server event stream is connected. */
export function useWorkspaceEventStreamOpen(): boolean {
	return useContext(WorkspaceEventStreamOpenContext);
}

/**
 * The interval a workspace read polls at: never while the stream is open,
 * because its events say when to read, and at its own cadence without it.
 */
export function workspacePollMs(
	streamOpen: boolean,
	fallbackMs: number | false,
): number | false {
	return streamOpen ? false : fallbackMs;
}

/**
 * Follows one workspace's server events: access, files, proposals, runs and
 * drafts. Each hint refetches the canonical reads; it never carries data. A
 * broken stream reports closed (readers return to their own polling), retries
 * with backoff, and refetches everything once it reconnects because events may
 * have been missed. A stream the server ends on time resumes from its cursor,
 * so nothing is missed and nothing is read again. A refused stream means
 * access changed, so the access check reruns at once. A
 * hidden tab holds no stream and resumes from its cursor when it is seen again.
 */
export function useWorkspaceEventStream(workspaceId: string | null): boolean {
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	useEffect(() => {
		if (workspaceId === null) return;
		const progress: Progress = { cursor: undefined, gap: false };
		let controller: AbortController | undefined;
		let hiddenAt = Date.now();
		// A browser without HTTP/2, as on a local install, allows six connections
		// for all tabs together, so a tab nobody sees must not keep one.
		const sync = () => {
			if (!document.hidden === Boolean(controller)) return;
			if (document.hidden) {
				controller?.abort();
				controller = undefined;
				hiddenAt = Date.now();
				setOpen(false);
				return;
			}
			if (Date.now() - hiddenAt > EVENTS_KEPT_MS) progress.gap = true;
			controller = new AbortController();
			void followWorkspaceEvents({
				queryClient,
				workspaceId,
				progress,
				signal: controller.signal,
				setOpen,
			});
		};
		sync();
		document.addEventListener("visibilitychange", sync);
		return () => {
			document.removeEventListener("visibilitychange", sync);
			controller?.abort();
			setOpen(false);
		};
	}, [queryClient, workspaceId]);
	return open;
}

async function refreshFiles(queryClient: QueryClient, workspaceId: string) {
	const input = { workspaceId };
	const keys = [
		osQueryKeys.outputs(),
		osQuery.osWorkspaces.resources.list.key({ type: "query", input }),
		osQuery.osWorkspaces.gadgets.list.key({ type: "query", input }),
		osQuery.osWorkspaces.gadgets.get.key({ type: "query", input }),
		osQuery.osAppRuntime.client.key({ type: "query", input }),
	];
	await Promise.all(
		keys.map(async (queryKey) => {
			// Invalidation alone joins a first read that began before the save.
			await queryClient.cancelQueries({
				queryKey,
				type: "active",
				fetchStatus: "fetching",
				predicate: (query) => query.state.data === undefined,
			});
			await queryClient.invalidateQueries({ queryKey });
		}),
	);
}

/**
 * A refused stream cannot say when access comes back, but the organization's
 * stream can: an access change also moves the person's unread counts.
 */
async function waitForAccess(signal: AbortSignal, delay: number) {
	const changed = new AbortController();
	const unsubscribe = subscribeLiveChanges({
		onNotice: (notice) => {
			if (notice === "unread") changed.abort();
		},
	});
	try {
		await waitToReconnect(AbortSignal.any([signal, changed.signal]), delay);
	} finally {
		unsubscribe();
	}
}

/** Where the stream left off, kept while the tab is hidden. */
type Progress = {
	cursor: number | undefined;
	/** Events may have been missed since the last read. */
	gap: boolean;
};

async function followWorkspaceEvents(params: {
	queryClient: QueryClient;
	workspaceId: string;
	progress: Progress;
	signal: AbortSignal;
	setOpen: (open: boolean) => void;
}): Promise<void> {
	const { queryClient, workspaceId, progress, signal } = params;
	let retryMs = RETRY_MIN_MS;
	let refused = false;
	let filesReadAt = -Infinity;
	let filesTimer: ReturnType<typeof setTimeout> | undefined;
	signal.addEventListener(
		"abort",
		() => {
			if (filesTimer !== undefined) progress.gap = true;
			clearTimeout(filesTimer);
		},
		{ once: true },
	);
	const readFiles = () => {
		filesTimer = undefined;
		filesReadAt = Date.now();
		void refreshFiles(queryClient, workspaceId);
	};
	const apply = (kinds: readonly OsWorkspaceEventKind[]) => {
		if (kinds.includes("files"))
			filesTimer ??= setTimeout(
				readFiles,
				Math.max(0, filesReadAt + FILES_GAP_MS - Date.now()),
			);
		if (kinds.some((kind) => kind !== "files"))
			reconcileLiveWorkspace(queryClient, { workspaceId });
	};
	while (!signal.aborted) {
		let openedAt: number | undefined;
		try {
			for await (const event of readEventStream(
				(streamSignal) =>
					osWorkspaceEventStream(
						{ workspaceId, after: progress.cursor },
						{ signal: streamSignal },
					),
				signal,
			)) {
				openedAt ??= Date.now();
				if (signal.aborted) return;
				const firstCursor = progress.cursor === undefined;
				progress.cursor = event.cursor;
				refused = false;
				params.setOpen(true);
				if (progress.gap) {
					progress.gap = false;
					apply(["access", "files"]);
				} else apply(firstCursor ? [...event.kinds, "files"] : event.kinds);
			}
		} catch (error) {
			if (signal.aborted) return;
			progress.gap = true;
			progress.cursor = undefined;
			if (isWorkspaceAccessDenied(error) && !refused) {
				refused = true;
				void queryClient.invalidateQueries({
					queryKey: osQuery.osCollaborators.access.key({
						type: "query",
						input: { workspaceId },
					}),
				});
			}
		}
		if (signal.aborted) return;
		params.setOpen(false);
		if (openedAt && Date.now() - openedAt >= SETTLED_STREAM_MS)
			retryMs = RETRY_MIN_MS;
		await (refused
			? waitForAccess(signal, retryMs)
			: waitToReconnect(signal, retryMs));
		retryMs = Math.min(RETRY_MAX_MS, retryMs * 2);
	}
}
