import type { RuntimeStreamEvent } from "@tedix/api-contract/schemas/runtime-submissions";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { ConversationStreamStatus } from "@/lib/conversation-stream";
import {
	activeWorkspacesQueryOptions,
	canvasOutputsQueryOptions,
	outputDetailQueryOptions,
	workspaceCollaboratorsQueryOptions,
} from "@/lib/query-options/workspaces";
import { canvasGadgetDetailQueryOptions } from "@/lib/query-options/workspace-apps";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { optionalString } from "@tedix/worker-kit/text";

/**
 * A workspace event is only actionable when the server names its workspace.
 * D1/API remains canonical; this projection never invents rows from an event.
 */
export type LiveWorkspaceReference = {
	workspaceId: string;
	gadgetId?: string;
	outputId?: string;
};

export type LiveWorkspaceScope = LiveWorkspaceReference;

type WorkspaceEventListener = (event: RuntimeStreamEvent) => void;

const listeners = new Map<string, Set<WorkspaceEventListener>>();

function record(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null
		? (value as Record<string, unknown>)
		: null;
}

/**
 * Reads the identifiers canonical producers put on the event payload. Artifact
 * events carry their domain identifiers in `artifact.metadata`; direct domain
 * events may carry them at the payload root or inside their resource row.
 */
function workspaceReferenceFromEvent(
	event: RuntimeStreamEvent,
): LiveWorkspaceReference | null {
	const payload = record(event.payload);
	if (!payload) return null;
	const output = record(payload.output);
	const gadget = record(payload.gadget);
	const workspace = record(payload.workspace);
	const resource = record(payload.resource);
	const artifact = record(payload.artifact);
	const metadata = record(artifact?.metadata);
	const workspaceId =
		optionalString(payload.workspaceId) ??
		optionalString(output?.workspaceId) ??
		optionalString(gadget?.workspaceId) ??
		optionalString(workspace?.id) ??
		optionalString(resource?.workspaceId) ??
		optionalString(metadata?.workspaceId);
	if (!workspaceId) return null;
	return {
		workspaceId,
		gadgetId:
			optionalString(payload.gadgetId) ??
			optionalString(gadget?.id) ??
			optionalString(resource?.gadgetId) ??
			optionalString(metadata?.gadgetId),
		outputId:
			optionalString(payload.outputId) ??
			optionalString(output?.id) ??
			optionalString(resource?.outputId) ??
			optionalString(metadata?.outputId),
	};
}

export function subscribeLiveWorkspace(
	workspaceId: string,
	listener: WorkspaceEventListener,
): () => void {
	const workspaceListeners = listeners.get(workspaceId) ?? new Set();
	workspaceListeners.add(listener);
	listeners.set(workspaceId, workspaceListeners);
	return () => {
		workspaceListeners.delete(listener);
		if (
			workspaceListeners.size === 0 &&
			listeners.get(workspaceId) === workspaceListeners
		) {
			listeners.delete(workspaceId);
		}
	};
}

/** Called once at the shared stream pump, before fan-out reaches any surface. */
export function publishLiveWorkspaceEvent(event: RuntimeStreamEvent): void {
	const reference = workspaceReferenceFromEvent(event);
	if (!reference) return;
	for (const listener of listeners.get(reference.workspaceId) ?? []) {
		listener(event);
	}
}

function workspaceQueryKeys(scope: LiveWorkspaceScope): QueryKey[] {
	const keys: QueryKey[] = [
		activeWorkspacesQueryOptions().queryKey,
		canvasOutputsQueryOptions(scope.workspaceId).queryKey,
		osQuery.osWorkspaces.outputs.sourceStatus.key({
			type: "query",
			input: { workspaceId: scope.workspaceId },
		}),
	];
	if (scope.gadgetId) {
		keys.push(
			canvasGadgetDetailQueryOptions(scope.workspaceId, scope.gadgetId)
				.queryKey,
		);
	}
	if (scope.outputId) {
		keys.push(outputDetailQueryOptions(scope.outputId).queryKey);
	}
	return keys;
}

/**
 * Reads whose inputs vary (document, status filter, limit), so they match by
 * prefix: app lists (including Files), the Work and sidebar apps, the
 * caller's own role, the access list, proposals and drafts, and gadget runs.
 */
function workspacePrefixQueryKeys(workspaceId: string): QueryKey[] {
	const input = { workspaceId };
	return [
		osQueryKeys.workApps(),
		osQuery.osWorkspaces.gadgets.list.key({ type: "query", input }),
		osQuery.osWorkspaces.gadgets.get.key({ type: "query", input }),
		osQuery.osCollaborators.access.key({ type: "query", input }),
		workspaceCollaboratorsQueryOptions(workspaceId).queryKey,
		osQuery.osWorkspaces.collaboration.list.key({ type: "query", input }),
		// One proposal is read by its own id, without its workspace.
		osQuery.osWorkspaces.collaboration.get.key(),
		osQuery.osWorkspaces.executions.list.key({ type: "query", input }),
	];
}

/** Refetches only the active workspace projection from its D1/API owners. */
export function reconcileLiveWorkspace(
	queryClient: QueryClient,
	scope: LiveWorkspaceScope,
): void {
	for (const queryKey of workspaceQueryKeys(scope)) {
		void queryClient.invalidateQueries({ queryKey, exact: true });
	}
	for (const queryKey of workspacePrefixQueryKeys(scope.workspaceId)) {
		void queryClient.invalidateQueries({ queryKey });
	}
}

export function reconcileLiveWorkspaceEvent(
	queryClient: QueryClient,
	workspaceId: string,
	event: RuntimeStreamEvent,
): boolean {
	const reference = workspaceReferenceFromEvent(event);
	if (!reference || reference.workspaceId !== workspaceId) return false;
	reconcileLiveWorkspace(queryClient, reference);
	return true;
}

/**
 * Reconnect recovery is deliberately a canonical read, not replay projection:
 * Workspace mutations can originate outside the followed Home conversation.
 */
export function createWorkspaceReconnectReconciler(
	queryClient: QueryClient,
	getScope: () => LiveWorkspaceScope,
): (status: ConversationStreamStatus) => void {
	let gapObserved = false;
	return (status) => {
		if (status === "connecting" || status === "reconnecting") {
			gapObserved = true;
			return;
		}
		if (status !== "open" || !gapObserved) return;
		gapObserved = false;
		reconcileLiveWorkspace(queryClient, getScope());
	};
}

/** Clears workspace listeners when browser capabilities are torn down. */
export function resetLiveWorkspaceSubscribers(): void {
	listeners.clear();
}
