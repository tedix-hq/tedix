import type { WorkspaceScope } from "./env";
import type { WorkspaceStorage } from "./runtime";

export interface PendingOutputTransfer {
	scope: WorkspaceScope;
	targetWorkspaceId: string;
	transferId: string;
}

export function readPendingOutputTransfers(store: WorkspaceStorage) {
	return (
		store.get<Record<string, PendingOutputTransfer>>("output-transfers") ?? {}
	);
}

export function writePendingOutputTransfers(
	store: WorkspaceStorage,
	transfers: Record<string, PendingOutputTransfer>,
) {
	store.put("output-transfers", transfers);
}

export function documentTransferOwnerKey(outputId: string) {
	return `document-transfer-owner:${outputId}`;
}

export function incomingOutputKey(outputId: string) {
	return `incoming-output:${outputId}`;
}
