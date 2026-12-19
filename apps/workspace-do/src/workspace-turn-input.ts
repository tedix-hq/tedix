import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { ActorKind } from "./env";

export function isAgentBrowserTurn(actorKind: ActorKind, actorId: string) {
	return (
		actorKind === "external_agent" &&
		actorId.startsWith("external-agent-session:")
	);
}

export function appFocusPrompt(focus: WorkspaceChatFocus | undefined): string {
	return focus
		? `\n\n${wrapUntrustedInput(JSON.stringify(focus), "app_focus")}`
		: "";
}
