import { computer } from "@/lib/this-computer";
import { germanCopy } from "@/shared/os-copy-de";
import { Terminal } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { SettingsRow } from "@/components/kumo/settings-row";
import { TOOL_APPS } from "@/lib/desktop-panel";
import { foundTools, otherRunners } from "@/lib/desktop-panel-agents";
import type {
	DesktopShellApi,
	PanelLink,
	PanelState,
} from "@/lib/desktop-shell";
import {
	AgentStatusRow,
	type AgentStatusRowModel,
} from "./desktop-agent-status-row";
import {
	chatGptStatusRow,
	claudeCoworkStatusRow,
} from "./desktop-agent-chat-status";
import { runnerStatusRow, toolStatusRow } from "./desktop-agent-tool-status";
import { RunEventsRow } from "./desktop-run-events-row";
import { PanelGroup } from "./desktop-settings-panel-parts";

/**
 * Every agent app in one list with the same layout. Apps found on this Mac
 * come first; the multi-agent app is one optional choice.
 */
const AGENT_APPS = [
	{
		app: "claude",
		title: "Claude",
		what: [
			"Anthropic’s Claude Code for coding and the Claude app for chat.",
			"Claude Code zum Programmieren und die Claude-App zum Chatten, beide von Anthropic.",
		],
		install: "install-claude",
	},
	{
		app: "chatgpt",
		title: "ChatGPT and Codex",
		what: [
			"OpenAI’s Codex for coding and the ChatGPT app for chat.",
			"Codex zum Programmieren und die ChatGPT-App zum Chatten, beide von OpenAI.",
		],
		install: "install-codex",
	},
	{
		app: "devin",
		title: "Devin",
		what: ["Cognition’s coding agent.", "Programmieragent von Cognition."],
		install: "install-devin",
	},
	{
		app: "opencode",
		title: "OpenCode",
		what: [
			"Open-source coding agent that works with many AI models.",
			"Quelloffener Programmieragent, der viele KI-Modelle unterstützt.",
		],
		install: "install-opencode",
	},
	{
		app: "cursor",
		title: "Cursor",
		what: [
			"Code editor with a built-in coding agent.",
			"Code-Editor mit integriertem Programmieragenten.",
		],
		install: "install-cursor",
	},
	{
		app: "antigravity",
		title: "Antigravity",
		what: [
			"Google’s agent coding app.",
			"Googles App zum Programmieren mit Agenten.",
		],
		install: undefined,
	},
	{
		app: "t3",
		title: "T3",
		what: [
			"Optional: one app that runs several agents (Claude, Codex, OpenCode) side by side.",
			"Optional: eine App, in der mehrere Agenten (Claude, Codex, OpenCode) nebeneinander laufen.",
		],
		install: "install-t3",
	},
] as const satisfies readonly {
	app: string;
	title: string;
	what: readonly [string, string];
	install: PanelLink | undefined;
}[];
type AgentApp = (typeof AGENT_APPS)[number]["app"];

function agentRows(
	state: PanelState,
	api: DesktopShellApi,
): {
	groups: Map<AgentApp, AgentStatusRowModel[]>;
	loose: AgentStatusRowModel[];
} {
	const groups = new Map<AgentApp, AgentStatusRowModel[]>();
	const loose: AgentStatusRowModel[] = [];
	const add = (app: AgentApp | undefined, row: AgentStatusRowModel) => {
		if (!app) return loose.push(row);
		groups.set(app, [...(groups.get(app) ?? []), row]);
	};

	for (const tool of foundTools(state)) {
		add(TOOL_APPS[tool.id], toolStatusRow(state, api, tool));
	}
	if (state.setup.desktopApps.chatgpt || groups.has("chatgpt")) {
		add("chatgpt", chatGptStatusRow(state, api));
	}
	if (state.setup.desktopApps.claude) {
		add("claude", claudeCoworkStatusRow(state, api));
	}
	for (const runner of otherRunners(state)) {
		loose.push(runnerStatusRow(api, runner));
	}
	return { groups, loose };
}

export function AgentsBody({
	state,
	api,
}: {
	state: PanelState;
	api: DesktopShellApi;
}) {
	const { groups, loose } = agentRows(state, api);
	const isFound = (app: AgentApp) =>
		Boolean(groups.get(app)?.length || state.setup.desktopApps[app]);
	const organizations = state.setup.organizationProfiles;
	return (
		<>
			<p className="type-tedix-body text-kumo-subtle">
				{germanCopy(
					`These apps are optional: chats and Tedi work without them. Choose which ones Tedix can use on this ${computer}. Once approved, they can automatically start assigned work. Connect lets you use Tedix inside an app.`,
					"Diese Apps sind optional: Chats und Tedi funktionieren auch ohne sie. Wähle, welche Apps Tedix auf diesem Gerät verwenden darf. Nach der Freigabe können sie zugewiesene Aufgaben automatisch starten. Verbinde eine App, wenn du Tedix darin nutzen möchtest.",
				)}
			</p>
			{Boolean(organizations?.length) && (
				<PanelGroup>
					<SettingsRow title={germanCopy("Organization", "Organisation")}>
						<Select
							disabled={
								state.busy ||
								Object.values(state.setup.steps).some((step) =>
									Boolean(step.working),
								)
							}
							onValueChange={(value) =>
								void api
									.setup("select-organization", String(value))
									.catch(() => {})
							}
							value={state.setup.organization || null}
						>
							<SelectTrigger
								aria-label={germanCopy("Organization", "Organisation")}
							>
								<SelectValue
									placeholder={germanCopy(
										"Choose an organization",
										"Organisation auswählen",
									)}
								>
									{
										organizations?.find(
											(org) => org.id === state.setup.organization,
										)?.name
									}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{organizations?.map((org) => (
									<SelectItem key={org.id} value={org.id}>
										{org.name}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</SettingsRow>
				</PanelGroup>
			)}
			{[
				...AGENT_APPS.filter(({ app }) => isFound(app)),
				...AGENT_APPS.filter(({ app }) => !isFound(app)),
			].map(({ app, title, what, install }) => {
				const items = groups.get(app) ?? [];
				const name = app === "t3" ? (state.setup.t3Name ?? title) : title;
				const description = germanCopy(what[0], what[1]);
				if (!items.length) {
					const desktop = state.setup.desktopApps[app];
					if (!desktop && !install) return null;
					return (
						<PanelGroup description={description} key={app} title={name}>
							<SettingsRow
								description={
									desktop
										? germanCopy(
												`Open ${name} and sign in. Tedix finds it when you come back.`,
												`Öffne ${name} und melde dich an. Tedix erkennt die App, wenn du zurückkehrst.`,
											)
										: state.setup.looking
											? germanCopy("Checking…", "Wird geprüft …")
											: germanCopy(
													"Install it, then come back here to connect it.",
													"Installiere die App und kehre hierher zurück, um sie zu verbinden.",
												)
								}
								icon={
									state.setup.appIcons?.[app] ? (
										<img
											alt=""
											className="size-5 rounded-md object-contain"
											src={state.setup.appIcons[app]}
										/>
									) : (
										<Terminal size={18} />
									)
								}
								title={
									desktop
										? germanCopy("Found", "Gefunden")
										: germanCopy("Not installed", "Nicht installiert")
								}
							>
								{desktop ? (
									<Button
										onClick={() =>
											void api.open(
												app === "chatgpt" ? "chatgpt-app" : `${app}-app`,
											)
										}
										size="sm"
										variant="outline"
									>
										{germanCopy(
											`Open ${app === "chatgpt" ? "ChatGPT" : name}`,
											`${app === "chatgpt" ? "ChatGPT" : name} öffnen`,
										)}
									</Button>
								) : install && !state.setup.looking ? (
									<Button
										onClick={() => void api.open(install)}
										size="sm"
										variant="outline"
									>
										{germanCopy(
											`Get ${app === "chatgpt" ? "Codex" : name}`,
											`${app === "chatgpt" ? "Codex" : name} herunterladen`,
										)}
									</Button>
								) : null}
							</SettingsRow>
						</PanelGroup>
					);
				}
				return (
					<PanelGroup description={description} key={app} title={name}>
						{items.map((row) => (
							<AgentStatusRow key={row.key} row={row} />
						))}
						<RunEventsRow api={api} name={name} state={state} toolId={app} />
					</PanelGroup>
				);
			})}
			{loose.length ? (
				<PanelGroup title={germanCopy("Other agents", "Weitere Agenten")}>
					{loose.map((row) => (
						<SettingsRow
							className="items-start sm:items-start"
							description={row.lines}
							icon={row.icon ? <row.icon size={18} /> : undefined}
							title={row.title}
						>
							<span className="flex flex-wrap items-center gap-1.5 sm:justify-end">
								{row.controls}
							</span>
						</SettingsRow>
					))}
				</PanelGroup>
			) : null}
		</>
	);
}
