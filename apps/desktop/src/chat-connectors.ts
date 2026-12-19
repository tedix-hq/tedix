import type { PanelApi, PanelState } from "./api";
import { checkAgain } from "./setup-controls";
import { button, el, type Child } from "./ui-dom";

declare const tedixShell: PanelApi;

const CLAUDE_PLUGIN_SUB =
	"Adds the Tedix connector to your Claude account, so chat and Cowork can use it.";

/** The address chat apps connect to. */
const TEDIX_MCP_ADDRESS = "https://connect.mcp.tedix.dev/mcp";

export const CHATGPT_CHAT_SUB =
	"Check or sign in to Tedix in your ChatGPT workspace under Plugins → Tedix. To add a custom MCP server, use a workspace that allows it.";

/** Adding Tedix to ChatGPT chat as a custom MCP server, on chatgpt.com. */
export function chatgptChatSteps(): HTMLElement {
	const step = (text: string, control?: Child) =>
		el("li", "", el("span", "", text), control);
	return el(
		"div",
		"steps",
		el(
			"ol",
			"",
			step(
				"Copy the Tedix address.",
				button(
					"Copy",
					"plain",
					() => tedixShell.copy(TEDIX_MCP_ADDRESS),
					false,
					{ done: "Copied", key: "copy-chatgpt-address" },
				),
			),
			step(
				"If Tedix is missing, choose + → Add custom MCP server, name it Tedix and paste the address.",
			),
			step(
				"Keep OAuth for sign-in, accept the warning, choose Create as a plugin and sign in to Tedix.",
			),
		),
	);
}

/**
 * What the Claude (Cowork) row says and offers now: Connect opens Claude's
 * own add-connector dialog with Tedix filled in, and the row says Connected
 * once the account's connector checks in. The plugin file stays as a
 * fallback for Claude setups that cannot add a custom connector.
 */
export function claudeCowork(state: PanelState): {
	sub: string;
	connected: boolean;
	working?: string;
	control?: HTMLElement;
	below?: HTMLElement | false;
} {
	const connection = state.setup.cowork.connection;
	if (connection === "signed-in")
		return {
			sub: "Tedix works in Claude chat and Cowork.",
			connected: true,
		};
	if (connection === "checking")
		return { sub: CLAUDE_PLUGIN_SUB, connected: false, working: "Checking…" };
	const added = connection === "signed-out";
	return {
		sub: added
			? "Tedix is added to Claude. Connect it under Customize → Connectors → Tedix."
			: connection === "unknown"
				? "Connect, then open the Code tab in Claude once so Tedix can check the connection."
				: CLAUDE_PLUGIN_SUB,
		connected: false,
		control: el(
			"span",
			"controls",
			added
				? button("Open Connectors", "plain", () =>
						tedixShell.open("claude-connectors"),
					)
				: button("Connect Claude", "plain", () =>
						tedixShell.open("connect-claude"),
					),
			checkAgain(),
		),
		below:
			!added &&
			el(
				"p",
				"",
				"Can’t add a connector? ",
				button("Save the plugin file", "link", () =>
					tedixShell.action("save-claude-plugin"),
				),
				" and choose Add → Upload plugin in Claude.",
			),
	};
}
