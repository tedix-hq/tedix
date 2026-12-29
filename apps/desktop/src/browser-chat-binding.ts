import type { BrowserChat } from "@tedix/api-contract/schemas/machine-tool-inputs";

/** The key comes from the signed-in OS chat, independently of the local socket. */
export function matchesAgentBrowserChat(
	open: BrowserChat | null,
	organization: string,
	chat: string,
	tedi: string,
) {
	return (
		open !== null &&
		!open.sharedOnly &&
		open.organization === organization &&
		open.chat === chat &&
		open.tedi.id === tedi
	);
}
