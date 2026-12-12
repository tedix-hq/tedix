import { formatDateTime } from "@/lib/time";
import {
	BracketsCurly,
	ChatCircle,
	CircleNotch,
	Code,
	Cursor,
	Cube,
	ShieldCheck,
	Terminal,
} from "@phosphor-icons/react";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { Loader } from "@/components/kumo/loader";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { SettingsRow } from "@/components/kumo/settings-row";
import { cn } from "@/lib/utils";
import type {
	DesktopShellApi,
	PanelLink,
	PanelState,
} from "@/lib/desktop-shell";
import {
	CHATGPT_CHAT_SUB,
	EXECUTOR_NAMES,
	TOOL_APPS,
	checkAgainDesc,
	claudeCoworkView,
	foundTools,
	namedAgentTool,
	otherRunners,
	plainUsage,
	runnerFor,
	tasksToggleCommand,
	tedixAccountSummary,
	toolView,
	type PanelCommand,
} from "@/lib/desktop-panel";
import {
	FailNote,
	PanelButton,
	PanelGroup,
	PanelToggle,
	ReadyMark,
	runPanelCommand,
	toneClass,
} from "./desktop-settings-panel-parts";
import { ChatGptChatSteps, ClaudeCoworkFallback } from "./desktop-this-mac";

const TOOL_ICON: Record<string, React.ComponentType<{ size?: number }>> = {
	claude: ChatCircle,
	codex: BracketsCurly,
	t3: Terminal,
	cursor: Cursor,
	antigravity: Cursor,
	devin: Cube,
	opencode: Code,
};

function RemoveTedixButton({
	tool,
	api,
}: {
	tool: { id: string; name: string };
	api: DesktopShellApi;
}) {
	const [busy, setBusy] = useState(false);
	const label = `Remove Tedix from ${tool.name}`;
	return (
		<Button
			aria-label={label}
			disabled={busy}
			loading={busy}
			onClick={() => {
				setBusy(true);
				void api
					.setup("remove", tool.id)
					.catch(() => {})
					.finally(() => setBusy(false));
			}}
			size="sm"
			title={label}
			variant="ghost"
		>
			Remove Tedix
		</Button>
	);
}

/* ------------------------------------------------------------------ */
/* Agents                                                              */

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

interface AgentRowModel {
	key: string;
	icon?: React.ComponentType<{ size?: number }>;
	image?: string;
	title: string;
	lines: React.ReactNode[];
	tone?: "warn";
	controls: React.ReactNode[];
	below?: React.ReactNode;
}

function agentRows(
	state: PanelState,
	api: DesktopShellApi,
): {
	groups: Map<AgentApp, AgentRowModel[]>;
	loose: AgentRowModel[];
} {
	const groups = new Map<AgentApp, AgentRowModel[]>();
	const loose: AgentRowModel[] = [];
	const add = (app: AgentApp | undefined, row: AgentRowModel) => {
		if (!app) return loose.push(row);
		groups.set(app, [...(groups.get(app) ?? []), row]);
	};
	for (const tool of foundTools(state)) {
		const named = namedAgentTool(tool);
		const view = toolView(state, named);
		const runner = runnerFor(state, named);
		const enrollment = state.setup.steps[`run:${named.executor}`];
		const on = Boolean(runner?.enabled);
		const limit = on
			? state.setup.routing?.limits?.[named.executor]
			: undefined;
		const report = on
			? state.setup.routing?.usage?.[named.executor]
			: undefined;
		const usageText = report ? plainUsage(report.text, named.name) : "";
		const usage = usageText
			? { text: usageText, near: report?.near }
			: undefined;
		const identity = tedixAccountSummary(
			named.tedixAccount,
			state.setup.app.state === "in" ? state.setup.app.email : "",
		);
		const app = TOOL_APPS[named.id];
		const action = view.action?.recheck ? undefined : view.action;
		const lines: React.ReactNode[] = [
			<div key="identity">{identity.text}</div>,
			!identity.mismatch && named.grant?.lastSuccessfulCallAt ? (
				<div key="call">
					Last successful call:{" "}
					{formatDateTime(new Date(named.grant.lastSuccessfulCallAt))}
				</div>
			) : null,
			<div key="state">
				{view.working ? (
					<span className="inline-flex items-center gap-1.5">
						<Loader size="sm" />
						{view.working}
					</span>
				) : limit ? (
					limit
				) : usage ? (
					<span>
						<div>{usage.text}</div>
						{view.sub ? <div>{view.sub}</div> : null}
					</span>
				) : (
					[named.bothInstalled ? "Connects the desktop app." : "", view.sub]
						.filter(Boolean)
						.join(" ")
				)}
			</div>,
		].filter(Boolean);
		const controls: React.ReactNode[] = [
			(named.id === "codex" || named.id === "claude") && (
				<Button
					key="account"
					onClick={() => void api.pickAccount(named.id as "codex" | "claude")}
					size="sm"
					variant="ghost"
				>
					Choose Tedix account…
				</Button>
			),
			view.cancel && (
				<CancelButton api={api} command={view.cancel} key="cancel" />
			),
			named.found === "found" &&
				named.tedix === "added" &&
				named.connection === "signed-in" &&
				named.readVerified &&
				!view.working &&
				!action && (
					<Button
						key="verify"
						onClick={() => void api.setup("verify", named.id).catch(() => {})}
						size="sm"
						variant="ghost"
					>
						Check account
					</Button>
				),
			view.ready ? (
				<ReadyMark key="ready" label={limit ? "Connected" : "Ready"} />
			) : action ? (
				<PanelButton api={api} desc={action} key="action" />
			) : null,
			named.tedix === "added" && (
				<RemoveTedixButton api={api} key="remove" tool={named} />
			),
			!runner || (!state.setup.signedIn && !on) ? (
				<Button
					disabled={
						Boolean(view.working || enrollment?.error) ||
						named.found !== "found"
					}
					key="enable"
					onClick={() => void api.setup("run-tasks", named.id).catch(() => {})}
					size="sm"
					variant="outline"
				>
					Enable tasks on this Mac
				</Button>
			) : (
				<span className="inline-flex items-center gap-2" key="tasks">
					<span className="type-tedix-body text-kumo-subtle">
						Tasks on this Mac
					</span>
					<PanelToggle
						checked={on}
						disabled={Boolean(view.working)}
						label={`Let ${named.name} work on Tedix tasks from this Mac`}
						onChange={(next) => {
							const command = tasksToggleCommand(state, named, next);
							if (command) void runPanelCommand(api, command).catch(() => {});
						}}
					/>
				</span>
			),
		].filter(Boolean);
		add(app, {
			key: named.id,
			icon: TOOL_ICON[named.id],
			image: app ? state.setup.appIcons?.[app] : undefined,
			title: named.name,
			lines,
			tone:
				identity.mismatch || (!view.working && (limit || usage?.near))
					? "warn"
					: view.tone === "warn"
						? "warn"
						: undefined,
			controls,
			below: (
				<FailNote
					api={api}
					details={view.details}
					error={view.error}
					retry={view.retry}
				/>
			),
		});
	}
	if (state.setup.desktopApps.chatgpt)
		add("chatgpt", {
			key: "chatgpt-chat",
			icon: ChatCircle,
			image: state.setup.appIcons?.chatgpt,
			title: "ChatGPT (Chat)",
			lines: [<div key="sub">{CHATGPT_CHAT_SUB}</div>],
			controls: [
				<Button
					key="plugins"
					onClick={() => void api.open("chatgpt-plugins")}
					size="sm"
					variant="outline"
				>
					Open Plugins
				</Button>,
			],
			below: <ChatGptChatSteps api={api} />,
		});
	if (state.setup.desktopApps.claude) {
		const cowork = claudeCoworkView(state);
		add("claude", {
			key: "claude-cowork",
			icon: ChatCircle,
			image: state.setup.appIcons?.claude,
			title: "Claude (Cowork)",
			lines: [
				<div key="sub">
					{cowork.checking ? (
						<span className="inline-flex items-center gap-1.5">
							<CircleNotch className="animate-spin" size={13} />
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
		});
	}
	for (const runner of otherRunners(state))
		loose.push({
			key: `runner:${runner.executor}`,
			icon: Terminal,
			title: EXECUTOR_NAMES[runner.executor] ?? "Other tool",
			lines: [],
			controls: [
				<span className="inline-flex items-center gap-2" key="tasks">
					<span className="type-tedix-body text-kumo-subtle">
						Tasks on this Mac
					</span>
					<PanelToggle
						checked={runner.enabled}
						label={`Let ${EXECUTOR_NAMES[runner.executor] ?? "this tool"} work on Tedix tasks from this Mac`}
						onChange={(on) =>
							void api.set(runner.index, "enabled", on).catch(() => {})
						}
					/>
				</span>,
			],
		});
	return { groups, loose };
}

function CancelButton({
	api,
	command,
}: {
	api: DesktopShellApi;
	command: PanelCommand;
}) {
	const [busy, setBusy] = useState(false);
	return (
		<Button
			disabled={busy}
			loading={busy}
			onClick={() => {
				setBusy(true);
				void runPanelCommand(api, command)
					.catch(() => {})
					.finally(() => setBusy(false));
			}}
			size="sm"
			variant="ghost"
		>
			Cancel
		</Button>
	);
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
			{Boolean(organizations?.length) && (
				<PanelGroup>
					<SettingsRow title="Organization for tasks">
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
							<SelectTrigger aria-label="Organization for tasks">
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
											: "Not installed"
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
							<SettingsRow
								className={cn(
									"sm:items-start",
									(row.image || row.icon) &&
										"sm:grid-cols-[2.25rem_minmax(12rem,1fr)_minmax(0,auto)]",
								)}
								description={
									<div className={toneClass(row.tone)}>
										{row.lines}
										{row.below}
									</div>
								}
								icon={
									row.image ? (
										<img
											alt=""
											className="size-5 rounded-md object-contain"
											src={row.image}
										/>
									) : row.icon ? (
										<row.icon size={18} />
									) : undefined
								}
								key={row.key}
								title={row.title}
							>
								<span className="flex flex-wrap items-center justify-end gap-1.5">
									{row.controls}
								</span>
							</SettingsRow>
						))}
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
							<span className="flex flex-wrap items-center justify-end gap-1.5">
								{row.controls}
							</span>
						</SettingsRow>
					))}
				</PanelGroup>
			) : null}
			{(state.setup.vaults ?? []).some((vault) => vault.found) ? (
				<PanelGroup title="Shared sign-ins">
					{(state.setup.vaults ?? [])
						.filter((vault) => vault.found)
						.map((vault) => {
							const stepKey = `vault:${vault.id}`;
							const ran = state.setup.steps[stepKey];
							return (
								<SettingsRow
									className="items-start sm:items-start"
									description={
										<div>
											<div>
												{ran?.working ? (
													<span className="inline-flex items-center gap-1.5">
														<Loader size="sm" />
														{ran.working}
													</span>
												) : vault.signedIn ? (
													`Signed in${vault.account ? ` as ${vault.account}` : ""}. Shared team credentials are ready.`
												) : (
													"Sign in through your browser so Tedix can load shared team credentials."
												)}
											</div>
											<FailNote
												api={api}
												details={ran?.details}
												error={ran?.error}
												retry={{
													type: "setup",
													action: "vault-sign-in",
													id: vault.id,
												}}
											/>
										</div>
									}
									icon={<ShieldCheck size={18} />}
									key={vault.id}
									title={vault.name}
								>
									<span className="flex flex-wrap items-center justify-end gap-1.5">
										{ran?.working ? (
											<>
												{ran.address?.startsWith("https://") ? (
													<PanelButton
														api={api}
														desc={{
															label: "Open sign-in again",
															kind: "plain",
															command: {
																type: "setup",
																action: "open-sign-in",
																id: stepKey,
															},
															key: `${stepKey}:open`,
														}}
													/>
												) : null}
												<CancelButton
													api={api}
													command={{
														type: "setup",
														action: "cancel",
														id: stepKey,
													}}
												/>
											</>
										) : vault.signedIn ? (
											<ReadyMark label="Connected" />
										) : (
											<PanelButton
												api={api}
												desc={{
													label: "Sign in",
													kind: "plain",
													command: {
														type: "setup",
														action: "vault-sign-in",
														id: vault.id,
													},
													pending: "Signing in…",
													key: `${stepKey}:signin`,
												}}
											/>
										)}
									</span>
								</SettingsRow>
							);
						})}
				</PanelGroup>
			) : null}
		</>
	);
}
