import type { PanelApi, PanelLink } from "./api";
import type { DesktopApp } from "./harness-target";
import { button } from "./onboarding-view";

declare const tedixShell: PanelApi;

export const AGENT_APPS: {
	id: string;
	app: DesktopApp;
	name: string;
	what: string;
	install?: PanelLink;
}[] = [
	{
		id: "claude",
		app: "claude",
		name: "Claude",
		what: "Anthropic’s Claude Code for coding and the Claude app for chat.",
		install: "install-claude",
	},
	{
		id: "codex",
		app: "chatgpt",
		name: "ChatGPT and Codex",
		what: "OpenAI’s Codex for coding and the ChatGPT app for chat.",
		install: "install-chatgpt",
	},
	{
		id: "devin",
		app: "devin",
		name: "Devin",
		what: "Cognition’s coding agent.",
		install: "install-devin",
	},
	{
		id: "opencode",
		app: "opencode",
		name: "OpenCode",
		what: "Open-source coding agent that works with many AI models.",
		install: "install-opencode",
	},
	{
		id: "cursor",
		app: "cursor",
		name: "Cursor",
		what: "Code editor with a built-in coding agent.",
		install: "install-cursor",
	},
	{
		id: "antigravity",
		app: "antigravity",
		name: "Antigravity",
		what: "Google’s agent coding app.",
	},
	{
		id: "t3",
		app: "t3",
		// Shown with the configured name, `t3Name`.
		name: "",
		what: "Optional: one app that runs several agents (Claude, Codex, OpenCode) side by side.",
		install: "install-t3",
	},
];

export function installButton(link: PanelLink, name: string) {
	return button(
		link === "install-chatgpt" ? "Get ChatGPT" : `Get ${name}`,
		"plain",
		() => void tedixShell.open(link),
	);
}
