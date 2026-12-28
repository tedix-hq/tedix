import { computer } from "./computer";
import {
	foundTools,
	namedAgentTool,
	openAgentApp,
	TOOL_APPS,
	TOOL_ICONS,
} from "./agent-tool-controls";
import { runnerFor, toolView } from "./agent-tool-view";
import type { PanelApi, PanelState } from "./api";
import {
	CHATGPT_CHAT_SUB,
	chatgptChatSteps,
	claudeCowork,
} from "./chat-connectors";
import type { DesktopApp } from "./harness-target";
import { AGENT_APPS, installButton } from "./onboarding-agent-apps";
import { button, done, row, type Screen } from "./onboarding-view";
import { act, checkAgain } from "./setup-controls";
import type { ToolRow } from "./setup-tools";
import { nextFix } from "./this-mac-check";
import { el } from "./ui-dom";

declare const tedixShell: PanelApi;

export function connectAppsScreen(
	now: PanelState,
	accountName: string,
): Screen {
	const { desktopApps } = now.setup;
	const toolRow = (tool: ToolRow, what: string) => {
		const named = namedAgentTool(tool);
		const run = now.setup.steps[`run:${named.executor}`];
		const settingUp = Boolean(run?.working || run?.error);
		const view = toolView(now, named, settingUp ? "tasks" : "connection");
		const runner = runnerFor(now, named);
		// Tasks need no connected app, so this comes first and Connect is the
		// optional way to use Tedix inside the app itself.
		const tasks = settingUp
			? undefined
			: runner?.enabled
				? done("Allowed")
				: button(`Use ${named.name}`, "plain", () => {
						if (runner && now.setup.signedIn)
							void tedixShell.set(runner.index, "enabled", true);
						else act("run-tasks", tool.id);
					});
		if (tasks && view.action) view.action.classList.add("quiet");
		const appId = TOOL_APPS[named.id];
		return row({
			key: `tool:${named.id}`,
			icon: TOOL_ICONS[named.id] ?? "bubble",
			image: appId && now.setup.appIcons?.[appId],
			title: named.name,
			status: view.ready ? undefined : "Found",
			sub: what,
			note: [
				named.bothInstalled ? "Connects the desktop app." : "",
				named.account === "signed-out" && named.canSignInAccount
					? "You’ll need to sign in first."
					: view.sub,
				run && now.setup.signInLeftOut,
			]
				.filter(Boolean)
				.join(" "),
			control: el(
				"span",
				"controls",
				!view.working && tasks,
				view.ready && done("Connected"),
				// A connected app can still have a step left, such as
				// adding or allowing hooks: show it beside Connected.
				view.action ||
					((view.ready ||
						(!view.working && named.connection === "signed-in")) &&
						openAgentApp(now, named)),
			),
			working: view.working,
			failed: view.error,
			details: view.details,
			retry: view.retry,
			cancel: view.cancel,
		});
	};
	const found = (id: string) =>
		foundTools(now).find((tool) => tool.id === id && tool.found === "found");
	/** A desktop app is here but its coding tool is not set up yet. */
	const openRow = (
		app: DesktopApp,
		name: string,
		what: string,
		note: string,
		label = `Open ${name}`,
	) =>
		row({
			key: `app:${app}`,
			icon: "bubble",
			image: now.setup.appIcons?.[app],
			title: name,
			status: "Found",
			sub: what,
			note,
			control: button(label, "plain", () => void tedixShell.open(`${app}-app`)),
		});
	const t3Name = now.setup.t3Name || "T3";
	// One neutral list: every agent app in the same row layout. Apps found on
	// this Mac come first; none is the required or primary path.
	const apps = AGENT_APPS.map((entry) => {
		const name = entry.id === "t3" ? t3Name : entry.name;
		const what = entry.what;
		const rows: HTMLElement[] = [];
		if (entry.id === "claude") {
			const code = found("claude");
			if (code) rows.push(toolRow(code, what));
			if (desktopApps.claude) {
				const cowork = claudeCowork(now);
				rows.push(
					row({
						key: "chat:claude",
						icon: "bubble",
						image: now.setup.appIcons?.claude,
						title: "Claude (Cowork)",
						status: cowork.connected ? undefined : "Found",
						sub: "Chat and Cowork in the Claude desktop app.",
						note: cowork.sub,
						control: cowork.connected
							? el(
									"span",
									"controls",
									done("Connected"),
									button("Open Claude", "quiet", () =>
										tedixShell.open("claude-app"),
									),
								)
							: cowork.control,
						working: cowork.working,
						below: cowork.below,
					}),
				);
				if (!code)
					rows.push(
						openRow(
							"claude",
							"Claude Code",
							what,
							"Open the Code tab in Claude once. Tedix finds it when you come back.",
							"Open Claude",
						),
					);
			}
		} else if (entry.id === "codex") {
			const codex = found("codex");
			if (codex) rows.push(toolRow(codex, what));
			if (desktopApps.chatgpt) {
				rows.push(
					row({
						key: "chat:chatgpt",
						icon: "bubble",
						image: now.setup.appIcons?.chatgpt,
						title: "ChatGPT (Chat)",
						status: "Found",
						sub: "Chat in the ChatGPT desktop app.",
						note: CHATGPT_CHAT_SUB,
						control: button("Open Plugins", "plain", () =>
							tedixShell.open("chatgpt-plugins"),
						),
						below: chatgptChatSteps(),
					}),
				);
				if (!codex)
					rows.push(
						openRow(
							"chatgpt",
							"Codex",
							what,
							"Open ChatGPT and sign in. Tedix finds Codex when you come back.",
							"Open ChatGPT",
						),
					);
			}
		} else {
			const tool = found(entry.id);
			if (tool) rows.push(toolRow(tool, what));
			else if (desktopApps[entry.app])
				rows.push(
					openRow(
						entry.app,
						name,
						what,
						`Open ${name} and sign in. Tedix finds it when you come back.`,
					),
				);
		}
		const missing = !rows.length;
		if (missing && entry.install)
			rows.push(
				row({
					key: `install:${entry.id}`,
					icon: TOOL_ICONS[entry.id] ?? "window",
					image: now.setup.appIcons?.[entry.app],
					title: name,
					status: now.setup.looking ? "Looking…" : "Not installed",
					sub: what,
					control: now.setup.looking
						? undefined
						: installButton(entry.install, name),
				}),
			);
		return { found: !missing, rows };
	});
	const rows = [
		...apps.filter((app) => app.found),
		...apps.filter((app) => !app.found),
	].flatMap((app) => app.rows);
	// Only a real name: the sign-in may give the email address as the name.
	const firstName = accountName.includes("@")
		? ""
		: accountName.trim().split(/\s+/)[0];
	// Check this Mac: the first thing to fix, once the apps were looked at.
	if (!now.setup.looking) {
		const next = nextFix(now);
		rows.push(
			row({
				key: "check",
				icon: "laptop",
				title: next?.text ?? `Check your apps on this ${computer}`,
				sub: "",
				control: el(
					"span",
					"",
					next?.fix,
					!next?.fix?.classList.contains("recheck") &&
						checkAgain(`Check this ${computer}`),
				),
			}),
		);
	}
	return {
		headline: `Which apps can Tedix use on this ${computer}?`,
		sentence: el(
			"span",
			"",
			firstName ? `Welcome, ${firstName}. ` : "",
			`This step is optional: Tedix works without these apps. If you use one of them, Tedix can hand it tasks on this ${computer}, such as drafting a document or fixing a bug. Once approved, it can start assigned work automatically. To skip, choose Continue. You can set this up later in Settings → Agents.`,
		),
		rows,
		primary: {
			label: "Continue",
			click: () => void tedixShell.action("close-setup"),
		},
	};
}
