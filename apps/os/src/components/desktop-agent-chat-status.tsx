import { ChatCircle } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import { Loader } from "@/components/kumo/loader";
import { checkAgainDesc } from "@/lib/desktop-panel";
import { CHATGPT_CHAT_SUB, claudeCoworkView } from "@/lib/desktop-panel-agents";
import type { DesktopShellApi, PanelState } from "@/lib/desktop-shell";
import { formatDateTime } from "@/lib/time";
import type { AgentStatusRowModel } from "./desktop-agent-status-row";
import { ChatGptChatSteps } from "./desktop-chatgpt-chat-steps";
import { ClaudeCoworkFallback } from "./desktop-claude-cowork-fallback";
import { PanelButton, ReadyMark } from "./desktop-settings-panel-parts";

export function chatGptStatusRow(
	state: PanelState,
	api: DesktopShellApi,
): AgentStatusRowModel {
	const chat = state.setup.chatGpt;
	const chatCheck = state.setup.steps["check:chatgpt"];
	const checking = chatCheck?.working;
	return {
		key: "chatgpt-chat",
		icon: ChatCircle,
		image: state.setup.appIcons?.chatgpt,
		title: "ChatGPT (Chat)",
		lines: [
			<div key="sub" aria-live="polite">
				<div>
					{state.setup.desktopApps.chatgpt
						? "ChatGPT installed"
						: "ChatGPT desktop app not found"}{" "}
					·{" "}
					{checking ?? chatCheck?.error ?? chat?.status ?? "Plugin unverified"}
				</div>
				{checking || chatCheck?.error ? null : chat?.lastCall ? (
					<div>
						Last successful Tedix call in ChatGPT ·{" "}
						{formatDateTime(new Date(chat.lastCall))}
					</div>
				) : (
					<div>
						{chat?.checkedAt ? "No verified call in the last 24 hours. " : ""}
						In a new ChatGPT chat, ask “Use Tedix to show my account.” Then
						check again here.
					</div>
				)}
				{chat?.checkedAt && (
					<div>Checked {formatDateTime(new Date(chat.checkedAt))}</div>
				)}
			</div>,
		],
		controls: [
			<Button
				key="chatCheck"
				disabled={Boolean(checking)}
				onClick={() => void api.setup("check", "chatgpt").catch(() => {})}
				size="sm"
				variant="outline"
			>
				Check again
			</Button>,
			<Button
				key="plugins"
				onClick={() => void api.open("chatgpt-plugins")}
				size="sm"
				variant="outline"
			>
				Open Plugins
			</Button>,
		],
		below: (
			<details>
				<summary className="cursor-pointer">Set up Tedix in ChatGPT</summary>
				{CHATGPT_CHAT_SUB}
				<ChatGptChatSteps api={api} />
			</details>
		),
	};
}

export function claudeCoworkStatusRow(
	state: PanelState,
	api: DesktopShellApi,
): AgentStatusRowModel {
	const cowork = claudeCoworkView(state);
	return {
		key: "claude-cowork",
		icon: ChatCircle,
		image: state.setup.appIcons?.claude,
		title: "Claude (Cowork)",
		lines: [
			<div key="sub">
				{cowork.checking ? (
					<span className="inline-flex items-center gap-1.5">
						<Loader size="sm" />
						{cowork.sub}
					</span>
				) : (
					cowork.sub
				)}
			</div>,
		],
		controls: [
			cowork.connected ? (
				<ReadyMark key="ready" label="Connected" />
			) : cowork.action ? (
				<PanelButton api={api} desc={cowork.action} key="action" />
			) : null,
			cowork.connected ? (
				<Button
					key="open"
					onClick={() => void api.open("claude-app")}
					size="sm"
					variant="ghost"
				>
					Open Claude
				</Button>
			) : cowork.checking ? null : (
				<PanelButton api={api} desc={checkAgainDesc()} key="check" />
			),
		],
		below: cowork.fallback ? <ClaudeCoworkFallback api={api} /> : null,
	};
}
