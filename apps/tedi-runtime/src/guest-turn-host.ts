import type {
	GuestBrowserViewer,
	GuestTurnScope,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import type { WorkspaceViewer } from "@tedix/auth/workspace-viewer-token";
import type { ToolSet } from "ai";
import type { PlatformClient } from "./brain/platform-client";
import type { BridgeTurnInput, RecentTurn } from "./bridge-turn-input";
import type { CronToolInput } from "./cron-tool-input";
import type { AgentMcpRuntime } from "./mcp-client-runtime";

export interface GuestTurnHost {
	ensureIdentity(hints: { tediId: string; orgId: string }): Promise<void>;
	getPlatformClient(): Promise<Pick<
		PlatformClient,
		"findSkills" | "listSkillsForTedi" | "getSkillForMcp"
	> | null>;
	/** Signs who sent this chat message, for a call the API answers as them. */
	signWorkspaceViewer(viewer: WorkspaceViewer): Promise<string>;
	getMcpRuntime(): Promise<Pick<AgentMcpRuntime, "executeTool"> | null>;
	getGuestBrowserTools(preview?: {
		scope: GuestTurnScope;
		viewer: GuestBrowserViewer;
	}): ToolSet;
	scheduleGuestReminder(
		input: CronToolInput,
		sessionKey: string,
		reminder?: { userId: string; text: string },
	): Promise<unknown>;
	getPoppyAgentTools(): ToolSet;
	dispatchTurnMemoryEffects(
		input: Pick<BridgeTurnInput, "runId" | "executionEvidence"> & {
			user: RecentTurn;
			assistant: RecentTurn;
			sessionKey: string;
			origin: string;
		},
	): Promise<void>;
}
