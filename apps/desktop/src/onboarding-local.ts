import { SUGGESTED_LOCAL_MODEL } from "@tedix/api-contract/schemas/local-model";
import {
	namedAgentTool,
	openAgentApp,
	TOOL_APPS,
	TOOL_ICONS,
} from "./agent-tool-controls";
import type { PanelApi, PanelState } from "./api";
import { AGENT_APPS, installButton } from "./onboarding-agent-apps";
import { button, done, row, type Screen } from "./onboarding-view";
import { el } from "./ui-dom";

declare const tedixShell: PanelApi;

const plural = (count: number, word: string) =>
	`${count} ${word}${count === 1 ? "" : "s"}`;

/** Trying Tedix on this Mac: what it can use here, with no account. */
export function localScreen(now: PanelState): Screen {
	const heading = (text: string) => el("div", "title", text);
	const models = now.app.localModels.map((server) =>
		row({
			key: `model:${server.label}`,
			icon: "laptop",
			title: server.label,
			sub: server.models
				? `${plural(server.models, "model")} ready.`
				: server.reachable
					? server.provider === "ollama"
						? `Running. Get a chat model such as ${SUGGESTED_LOCAL_MODEL}, then check again.`
						: "Running. Load a chat model, then check again."
					: "Not running. Start it if you want to use it.",
			note: server.memory,
			control: server.models ? done("Found") : undefined,
		}),
	);
	const apps = now.setup.tools
		.filter((tool) => ["claude", "codex", "opencode"].includes(tool.id))
		.map((tool) => {
			const named = namedAgentTool(tool);
			const appId = TOOL_APPS[named.id];
			const open = openAgentApp(now, named);
			if (tool.found !== "found") {
				const get = AGENT_APPS.find((entry) => entry.id === named.id)?.install;
				return row({
					key: `local-app:${named.id}`,
					icon: TOOL_ICONS[named.id] ?? "bubble",
					title: named.name,
					sub: open
						? named.id === "claude"
							? "Open the Code tab in Claude once, then return here."
							: "Open the app and sign in, then return here."
						: "Install the app and sign in to use it for folder tasks.",
					control: open ?? (get && installButton(get, named.name)),
				});
			}
			const local = named.id === "claude" ? now.app.localClaude : undefined;
			const configured = local?.connection === "configured";
			const canChange = configured || local?.connection === "absent";
			return row({
				key: `local-app:${named.id}`,
				icon: TOOL_ICONS[named.id] ?? "bubble",
				image: appId && now.setup.appIcons?.[appId],
				title: named.name,
				status: "Found",
				sub: "In Tasks, choose this app under “Who should do this task?” to use your current account and plan.",
				note: !local
					? undefined
					: configured
						? "Local connection saved. Open the workspace and start a new Claude Code session to use it."
						: canChange
							? "Optional. Connect to let your own Claude Code sessions use workspace tools that can change files."
							: "Tedix couldn’t add workspace tools to Claude Code. You can still post tasks here.",
				control: canChange
					? button(
							configured ? "Remove" : "Connect",
							"plain",
							() => void tedixShell.localClaude(!configured),
							Boolean(local?.working),
						)
					: open,
				working: local?.working,
				failed: local?.error,
			});
		});
	return {
		headline: "AI on this Mac",
		sentence:
			"Choose Me to work without AI. You can choose an app later in Tasks, under “Who should do this task?”. Apps can edit files in this folder and send their contents to an AI provider, which may charge you.",
		rows: [
			heading("AI models on this Mac"),
			...models,
			el(
				"div",
				"controls",
				button(
					"Check for models again",
					"quiet",
					() => void tedixShell.action("check-local-models"),
				),
				button(
					"Chat on this Mac",
					"plain",
					() => void tedixShell.action("local-model"),
				),
			),
			heading("Use an agent app"),
			...apps,
			row({
				key: "local-keys",
				icon: "shield",
				title: "Use your own API key",
				sub: "Tedix checks which models your existing Anthropic or OpenAI key can use. Running a task with that key sends the task, folder name and top-level file names to the provider, which may charge you. Never paste a key into a task.",
			}),
			heading("Cloudflare (optional)"),
			row({
				key: "local-cloudflare",
				icon: "bubble",
				title: "Cloudflare",
				sub: "Chat in the local workspace with Workers AI or AI Gateway. Prompts go to Cloudflare, which may charge your account.",
				control: button(
					"Connect Cloudflare",
					"plain",
					() => void tedixShell.action("start-local-cloudflare"),
				),
			}),
		],
		primary: {
			label: "Choose a folder",
			click: () => void tedixShell.action("start-local-workspace"),
		},
	};
}
