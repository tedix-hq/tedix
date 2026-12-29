import { computer } from "@/lib/this-computer";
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
		what: "Anthropic’s Claude Code for coding and the Claude app for chat.",
		install: "install-claude",
	},
	{
		app: "chatgpt",
		title: "ChatGPT and Codex",
		what: "OpenAI’s Codex for coding and the ChatGPT app for chat.",
		install: "install-codex",
	},
	{
		app: "devin",
		title: "Devin",
		what: "Cognition’s coding agent.",
		install: "install-devin",
	},
	{
		app: "opencode",
		title: "OpenCode",
		what: "Open-source coding agent that works with many AI models.",
		install: "install-opencode",
	},
	{
		app: "cursor",
		title: "Cursor",
		what: "Code editor with a built-in coding agent.",
		install: "install-cursor",
	},
	{
		app: "antigravity",
		title: "Antigravity",
		what: "Google’s agent coding app.",
		install: undefined,
	},
	{
		app: "t3",
		title: "T3",
		what: "Optional: one app that runs several agents (Claude, Codex, OpenCode) side by side.",
		install: "install-t3",
	},
] as const satisfies readonly {
	app: string;
	title: string;
	what: string;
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
				These apps are optional: chats and Tedi work without them. Choose which
				ones Tedix can use on this {computer}. Once approved, they can
				automatically start assigned work. Connect lets you use Tedix inside an
				app.
			</p>
			{Boolean(organizations?.length) && (
				<PanelGroup>
					<SettingsRow title="Organization">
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
							<SelectTrigger aria-label="Organization">
								<SelectValue placeholder="Choose an organization">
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
				if (!items.length) {
					const desktop = state.setup.desktopApps[app];
					if (!desktop && !install) return null;
					return (
						<PanelGroup description={what} key={app} title={name}>
							<SettingsRow
								description={
									desktop
										? `Open ${name} and sign in. Tedix finds it when you come back.`
										: state.setup.looking
											? "Checking…"
											: "Install it, then come back here to connect it."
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
								title={desktop ? "Found" : "Not installed"}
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
										Open {app === "chatgpt" ? "ChatGPT" : name}
									</Button>
								) : install && !state.setup.looking ? (
									<Button
										onClick={() => void api.open(install)}
										size="sm"
										variant="outline"
									>
										Get {app === "chatgpt" ? "Codex" : name}
									</Button>
								) : null}
							</SettingsRow>
						</PanelGroup>
					);
				}
				return (
					<PanelGroup description={what} key={app} title={name}>
						{items.map((row) => (
							<AgentStatusRow key={row.key} row={row} />
						))}
						<RunEventsRow api={api} name={name} state={state} toolId={app} />
					</PanelGroup>
				);
			})}
			{loose.length ? (
				<PanelGroup title="Other agents">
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
