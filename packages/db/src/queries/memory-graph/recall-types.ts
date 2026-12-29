import type { TenantScope } from "../../tenant-scope";
import type { OsWorkspaceViewer } from "../os-workspaces/workspaces";

export interface RecallScope extends TenantScope {
	tediId?: string;
	/**
	 * Adds what the tedi learned in chats this reader can open. `sessionKey`
	 * is the chat being answered now.
	 */
	chatReader?: OsWorkspaceViewer & { sessionKey?: string };
	domainIds?: string[];
	factTypes?: string[];
	minConfidence?: number;
	includeGraphAnchors?: boolean;
	now?: string;
}

export interface RecallCandidate {
	factId: string;
	score: number;
}
