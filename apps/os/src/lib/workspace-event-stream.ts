import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useState } from "react";
import { osApi } from "@/lib/api";
import { reconcileLiveWorkspace } from "@/lib/live-workspace-projection";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { isWorkspaceAccessDenied } from "@/lib/workspace-verification";

/** Leave transport overhead below the OS client's 15s request timeout. */
const WAIT_MS = 12_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 15_000;
const HELD_POLL_TIMEOUT_LIMIT = 3;

/**
 * How often workspace reads recheck while the event stream is open. Events
 * normally refresh them at once; this only covers a hint that never arrived.
 */
export const WORKSPACE_STREAM_FALLBACK_MS = 60_000;

const WorkspaceEventStreamOpenContext = createContext(false);
export const WorkspaceEventStreamProvider =
	WorkspaceEventStreamOpenContext.Provider;

/** True while this workspace's server event stream is connected. */
export function useWorkspaceEventStreamOpen(): boolean {
	return useContext(WorkspaceEventStreamOpenContext);
}

/**
 * The interval a workspace read polls at: its own fast cadence until the
 * stream is open, then the slow fallback. `false` stays `false`.
 */
export function workspacePollMs(
	streamOpen: boolean,
	fastMs: number | false,
): number | false {
	if (fastMs === false) return false;
	return streamOpen ? WORKSPACE_STREAM_FALLBACK_MS : fastMs;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
	});
}

/**
 * Follows one workspace's server events: access, proposals, runs and drafts.
 * Each hint refetches the canonical reads; it never carries data. A broken
 * stream reports closed (readers return to their fast polling), retries with
 * backoff, and refetches everything once it reconnects because events may
 * have been missed. A refused stream means access changed, so the access
 * check reruns at once.
 */
export function useWorkspaceEventStream(workspaceId: string): boolean {
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	useEffect(() => {
		const controller = new AbortController();
		void followWorkspaceEvents({
			queryClient,
			workspaceId,
			signal: controller.signal,
			setOpen,
		});
		return () => {
			controller.abort();
			setOpen(false);
		};
	}, [queryClient, workspaceId]);
	return open;
}

function isHeldPollTimeout(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return (
		error.name === "AbortError" ||
		error.name === "TimeoutError" ||
		/^API request timed out after \d+ms$/.test(error.message) ||
		(error.cause !== error && isHeldPollTimeout(error.cause))
	);
}

async function followWorkspaceEvents(params: {
	queryClient: QueryClient;
	workspaceId: string;
	signal: AbortSignal;
	setOpen: (open: boolean) => void;
}): Promise<void> {
	const { queryClient, workspaceId, signal } = params;
	let cursor: number | undefined;
	let retryMs = RETRY_MIN_MS;
	let consecutiveTimeouts = 0;
	let gap = false;
	function refreshFiles() {
		void queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() });
		void queryClient.invalidateQueries({
			queryKey: osQuery.osWorkspaces.resources.list.key({
				type: "query",
				input: { workspaceId },
			}),
		});
	}
	while (!signal.aborted) {
		try {
			if (cursor === undefined) {
				cursor = (
					await osApi.osCollaborators.events({ workspaceId }, { signal })
				).cursor;
				params.setOpen(true);
				retryMs = RETRY_MIN_MS;
				if (gap) {
					reconcileLiveWorkspace(queryClient, { workspaceId });
					refreshFiles();
				}
				gap = false;
				continue;
			}
			const next = await osApi.osCollaborators.events(
				{ workspaceId, after: cursor, waitMs: WAIT_MS },
				{ signal },
			);
			if (signal.aborted) return;
			cursor = next.cursor;
			consecutiveTimeouts = 0;
			if (next.kinds.length > 0) {
				if (next.kinds.includes("files")) refreshFiles();
				if (next.kinds.some((kind) => kind !== "files"))
					reconcileLiveWorkspace(queryClient, { workspaceId });
			}
		} catch (error) {
			if (signal.aborted) return;
			const accessDenied = isWorkspaceAccessDenied(error);
			// Replay from the same cursor: an interrupted hold does not lose events.
			if (cursor !== undefined && !accessDenied && isHeldPollTimeout(error)) {
				consecutiveTimeouts += 1;
				if (consecutiveTimeouts < HELD_POLL_TIMEOUT_LIMIT) {
					await sleep(RETRY_MIN_MS, signal);
					continue;
				}
			}
			params.setOpen(false);
			gap = true;
			cursor = undefined;
			consecutiveTimeouts = 0;
			if (accessDenied) {
				void queryClient.invalidateQueries({
					queryKey: osQuery.osCollaborators.access.key({
						type: "query",
						input: { workspaceId },
					}),
				});
			}
			await sleep(retryMs, signal);
			retryMs = Math.min(RETRY_MAX_MS, retryMs * 2);
		}
	}
}
