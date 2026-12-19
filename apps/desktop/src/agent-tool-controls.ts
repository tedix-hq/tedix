import type { PanelApi, PanelState } from "./api";
import type { IconName } from "./icons";
import type { ToolRow } from "./setup-tools";
import { button } from "./ui-dom";

declare const tedixShell: PanelApi;

/** The Mac app each coding tool comes with, for its icon. */
export const TOOL_APPS: Record<
	string,
	"chatgpt" | "claude" | "t3" | "cursor" | "antigravity" | "devin" | "opencode"
> = {
	codex: "chatgpt",
	claude: "claude",
	t3: "t3",
	cursor: "cursor",
	antigravity: "antigravity",
	devin: "devin",
	opencode: "opencode",
};

export const TOOL_ICONS: Record<string, IconName> = {
	claude: "prompt",
	codex: "brackets",
	t3: "window",
	cursor: "arrow",
	antigravity: "arrow",
	devin: "cube",
	opencode: "braces",
};

const agentToolName = (tool: Pick<ToolRow, "id" | "name">) =>
	tool.id === "codex"
		? "Codex"
		: tool.id === "claude"
			? "Claude Code"
			: tool.name;

export const namedAgentTool = (tool: ToolRow): ToolRow => {
	const name = agentToolName(tool);
	return name === tool.name ? tool : { ...tool, name };
};

export function openAgentApp(state: PanelState, tool: ToolRow) {
	const app = tool.id === "codex" ? "chatgpt" : tool.id;
	if (
		app !== "claude" &&
		app !== "chatgpt" &&
		app !== "t3" &&
		app !== "cursor" &&
		app !== "antigravity" &&
		app !== "devin" &&
		app !== "opencode"
	)
		return;
	if (!state.setup.desktopApps[app]) return;
	if (tool.found === "found" && !tool.desktop) return;
	return button(
		app === "chatgpt" &&
			tool.readVerified &&
			(tool.hookTrust === "untrusted" || tool.hookTrust === "unknown")
			? "Allow Tedix in ChatGPT"
			: `Open ${app === "chatgpt" ? "ChatGPT" : app === "claude" ? "Claude" : tool.name}`,
		"quiet",
		() => tedixShell.open(`${app}-app`),
	);
}

/** The tools on this Mac that Tedix can work with; absent ones are hidden. */
export const foundTools = (state: PanelState) =>
	state.setup.tools.filter(
		(tool) => tool.found !== "absent" && tool.tedix !== "unsupported",
	);
