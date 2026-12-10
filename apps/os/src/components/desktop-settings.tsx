import { formatDateTime } from "@/lib/time";
/**
 * The desktop-only settings pages: "This Mac" and "Agents". They render only
 * when the Tedix desktop app's `tedixShell` bridge is present — the preload
 * is granted to app-owned views only, so a plain browser never sees them.
 * The view logic lives in `@/lib/desktop-panel`; this file is the rendering.
 */
import {
	ArrowClockwise,
	BracketsCurly,
	ChatCircle,
	Check,
	CircleNotch,
	Code,
	Copy,
	Cursor,
	Cube,
	PlugsConnected,
	ShieldCheck,
	Terminal,
} from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Input } from "@/components/kumo/input";
import { Loader } from "@/components/kumo/loader";
import { SettingsSection } from "@/components/kumo/page";
import { SearchInput } from "@/components/kumo/search-input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { myWorkspacesDirectoryQueryOptions } from "@/lib/os-query-options";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { Surface } from "@/components/kumo/surface";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { cn } from "@/lib/utils";
import {
	type DesktopShellApi,
	type PanelState,
	type SessionProject,
	desktopShell,
} from "@/lib/desktop-shell";
import {
	CHATGPT_CHAT_SUB,
	EXECUTOR_NAMES,
	TEDIX_MCP_ADDRESS,
	TOOL_APPS,
	ago,
	checkAgainDesc,
	checkItem,
	claudeCoworkView,
	claudeWeeklyUsage,
	foundTools,
	namedAgentTool,
	otherRunners,
	orgName,
	person,
	plainUsage,
	routingItems,
	runnerAttentionRows,
	runnerFor,
	runningTaskSummary,
	sessionTools,
	setupDetails,
	summarizeRunnerProblem,
	tasksStopped,
	tasksToggleCommand,
	tedixAccountSummary,
	toolView,
	versionItem,
	type PanelActionDesc,
	type PanelCommand,
} from "@/lib/desktop-panel";

/* ------------------------------------------------------------------ */
/* The bridge and one command runner.                                   */

// Installed Desktop bridges do not offer IPC unsubscription. Keep one
// listener per bridge while Settings pages subscribe and unsubscribe locally.
const panelListeners = new WeakMap<
	DesktopShellApi,
	Set<(state: PanelState) => void>
>();

export function usePanelState(): {
	api: DesktopShellApi | undefined;
	state: PanelState | undefined;
} {
	const api = desktopShell();
	const [state, setState] = useState<PanelState | undefined>(undefined);
	useEffect(() => {
		if (!api) return;
		let listeners = panelListeners.get(api);
		if (!listeners) {
			const subscribers = new Set<(state: PanelState) => void>();
			api.onState((incoming) => {
				for (const notify of subscribers) notify(incoming);
			});
			panelListeners.set(api, subscribers);
			listeners = subscribers;
		}
		listeners.add(setState);
		let live = true;
		void api.state().then((incoming) => {
			if (live) setState(incoming);
		});
		return () => {
			live = false;
			listeners.delete(setState);
		};
	}, [api]);
	// The desktop app knows each organization only by its sign-in id. Show
	// the name the person knows it by, from their own organization list.
	const directory = useQuery({
		...myWorkspacesDirectoryQueryOptions({ limit: 100, offset: 0 }),
		enabled: Boolean(api),
	}).data?.data;
	const named = useMemo(
		() => (state ? withOrganizationNames(state, directory ?? []) : state),
		[state, directory],
	);
	return { api, state: named };
}

/** Replaces sign-in ids with organization names wherever the state lists them. */
export function withOrganizationNames(
	state: PanelState,
	directory: readonly {
		org: {
			organizationId: string;
			slug: string;
			name: string;
			descopeTenantId: string | null;
		};
	}[],
): PanelState {
	const profiles = state.setup.organizationProfiles;
	if (!profiles) return state;
	const nameOf = ({ id, name }: { id: string; name: string }) => {
		const bare = id.replace(/^org_/, "");
		const match = directory.find(
			({ org }) =>
				org.descopeTenantId === id ||
				org.organizationId === id ||
				org.slug === bare,
		);
		if (match) return match.org.name;
		// A profile the CLI named itself already carries a readable name.
		if (name !== id && name !== bare) return name;
		return id.startsWith("personal_") ? "Personal" : bare;
	};
	return {
		...state,
		setup: {
			...state.setup,
			organizationProfiles: profiles.map((profile) => ({
				...profile,
				name: nameOf(profile),
			})),
		},
	};
}

export async function runPanelCommand(
	api: DesktopShellApi,
	command: PanelCommand,
): Promise<void> {
	switch (command.type) {
		case "setup":
			return api.setup(command.action, command.id);
		case "panel":
			return api.action(command.name);
		case "set":
			return api.set(command.index, command.key, command.value);
		case "open":
			return api.open(command.link);
		case "openOs":
			return api.openOs(command.path);
		case "pickAccount":
			return api.pickAccount(command.host);
		case "copy":
			return api.copy(command.text);
		case "openWork":
			return api.openWork(command.itemId);
	}
}

/* ------------------------------------------------------------------ */
/* Small controls.                                                      */

const KIND_VARIANT = {
	primary: "default",
	plain: "outline",
	quiet: "ghost",
	link: "link",
} as const;

function PanelButton({
	desc,
	api,
	size = "sm",
}: {
	desc: PanelActionDesc;
	api: DesktopShellApi;
	size?: "sm" | "xs";
}) {
	const [busy, setBusy] = useState<string | undefined>(undefined);
	const [finished, setFinished] = useState<string | undefined>(undefined);
	const run = async () => {
		if (!desc.command) return;
		setBusy(desc.pending ?? "…");
		try {
			await runPanelCommand(api, desc.command);
			if (desc.done) {
				setFinished(desc.done);
				setTimeout(() => setFinished(undefined), 1500);
			}
		} catch {
			/* The next state push shows what happened. */
		} finally {
			setBusy(undefined);
		}
	};
	return (
		<Button
			aria-busy={busy !== undefined || undefined}
			disabled={desc.disabled || busy !== undefined}
			loading={busy !== undefined}
			onClick={() => void run()}
			size={size}
			variant={KIND_VARIANT[desc.kind]}
		>
			{busy ?? finished ?? desc.label}
		</Button>
	);
}

function PanelToggle({
	label,
	checked,
	onChange,
	disabled,
}: {
	label: string;
	checked: boolean;
	onChange: (on: boolean) => void;
	disabled?: boolean;
}) {
	return (
		<Switch
			aria-label={label}
			checked={checked}
			disabled={disabled}
			onCheckedChange={(on) => onChange(on === true)}
		/>
	);
}

function toneClass(tone: "good" | "warn" | "bad" | undefined) {
	return tone === "warn"
		? "text-kumo-warning"
		: tone === "bad"
			? "text-kumo-danger"
			: tone === "good"
				? "text-kumo-success"
				: "text-kumo-subtle";
}

/** One settings line: title and one muted line on the left, control right. */
function PanelItem({
	icon: Icon,
	image,
	title,
	sub,
	tone,
	plain,
	controls,
	below,
	api,
}: {
	icon?: React.ComponentType<{ size?: number }>;
	image?: string;
	title: React.ReactNode;
	sub?: React.ReactNode;
	tone?: "good" | "warn" | "bad";
	plain?: boolean;
	controls?: PanelActionDesc[];
	below?: React.ReactNode;
	api: DesktopShellApi;
}) {
	return (
		<SettingsRow
			className="items-start sm:items-start"
			description={
				<div className={toneClass(tone)}>
					{typeof sub === "string" ? (
						<span className="whitespace-pre-line">{sub}</span>
					) : (
						sub
					)}
					{below}
				</div>
			}
			icon={
				image ? (
					<img
						alt=""
						className="size-5 rounded-md object-contain"
						src={image}
					/>
				) : Icon ? (
					<Icon size={18} />
				) : undefined
			}
			title={<span className={plain ? "font-normal" : undefined}>{title}</span>}
		>
			<span className="flex flex-wrap items-center justify-end gap-1.5">
				{controls?.map((desc, index) => (
					<PanelButton
						api={api}
						desc={desc}
						key={desc.key ?? `${desc.label}:${index}`}
					/>
				))}
			</span>
		</SettingsRow>
	);
}

function PanelGroup({
	title,
	children,
}: {
	title?: string;
	children: React.ReactNode;
}) {
	return (
		<div className="grid gap-3">
			{title ? (
				<Text as="h3" role="section" weight="medium">
					{title}
				</Text>
			) : null}
			<SettingsRows>{children}</SettingsRows>
		</div>
	);
}

function SettingsDisclosure({
	label,
	children,
}: {
	label: string;
	children: React.ReactNode;
}) {
	return (
		<Collapsible>
			<CollapsibleDefaultTrigger className="w-full">
				{label}
			</CollapsibleDefaultTrigger>
			<CollapsibleContent>
				<div className="grid gap-5 pt-3">{children}</div>
			</CollapsibleContent>
		</Collapsible>
	);
}

/** A failed step's message, its retry, and the printed details to copy. */
function FailNote({
	error,
	retry,
	details,
	api,
}: {
	error?: string;
	retry?: PanelCommand;
	details?: string;
	api: DesktopShellApi;
}) {
	if (!error) return null;
	return (
		<div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-kumo-danger">
			<span>{error}</span>
			{retry ? (
				<Button
					onClick={() => void runPanelCommand(api, retry).catch(() => {})}
					size="xs"
					variant="link"
				>
					Retry
				</Button>
			) : null}
			{details ? (
				<Button onClick={() => void api.copy(details)} size="xs" variant="link">
					<Copy size={13} /> Details
				</Button>
			) : null}
		</div>
	);
}

function ReadyMark({ label = "Ready" }: { label?: string }) {
	return (
		<Badge variant="success">
			<Check size={12} weight="bold" /> {label}
		</Badge>
	);
}

const TOOL_ICON: Record<string, React.ComponentType<{ size?: number }>> = {
	claude: ChatCircle,
	codex: BracketsCurly,
	"thread-host": Terminal,
	cursor: Cursor,
	antigravity: Cursor,
	devin: Cube,
	opencode: Code,
};

/* ------------------------------------------------------------------ */
/* Shared bits of the two pages.                                        */

function AccountFoot({
	state,
	api,
}: {
	state: PanelState;
	api: DesktopShellApi;
}) {
	const { app } = state.setup;
	if (app.state !== "in") {
		return (
			<SettingsRow
				description={app.waiting ? "Waiting for your browser…" : undefined}
				icon={<ChatCircle size={18} />}
				title="Sign in to Tedix"
			>
				<Button
					onClick={() => void api.setup("app-sign-in")}
					size="sm"
					variant="outline"
				>
					Sign in
				</Button>
			</SettingsRow>
		);
	}
	const name = person(app);
	return (
		<SettingsRow
			description={[
				app.email !== name && app.email,
				state.setup.organization &&
					(state.setup.organizationProfiles?.find(
						(org) => org.id === state.setup.organization,
					)?.name ??
						orgName(state.setup.organization)),
			]
				.filter(Boolean)
				.join(" · ")}
			icon={
				<span className="grid size-8 place-items-center rounded-full bg-kumo-tint text-sm font-semibold text-kumo-default">
					{name.slice(0, 1).toUpperCase()}
				</span>
			}
			title={name}
		/>
	);
}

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
/* Sessions: one main switch, a tab per tool, a searchable project list. */

function SessionsPanel({
	state,
	api,
}: {
	state: PanelState;
	api: DesktopShellApi;
}) {
	const { setup } = state;
	const tools = sessionTools(state);
	const projects = setup.sessionProjects;
	const [tab, setTab] = useState<string | undefined>(undefined);
	const [query, setQuery] = useState("");
	const activeTab = tab && tools.includes(tab) ? tab : tools[0];
	const ran = Object.entries(setup.steps).find(([key]) =>
		key.startsWith("sessions"),
	)?.[1];

	if (!setup.signedIn)
		return (
			<Text tone="secondary">Sign in on this Mac to choose projects.</Text>
		);
	if (!tools.length)
		return <Text tone="secondary">No agent was found on this Mac.</Text>;
	if (!projects.length || !activeTab)
		return (
			<Text tone="secondary">
				{ran?.working
					? "Reading projects…"
					: ran?.error
						? `${ran.error} — try Check this Mac again.`
						: "No projects yet."}
			</Text>
		);

	const all = projects.map((project) => project.id);
	const anyOn = projects.some((project) =>
		tools.some((tool) => project.on[tool]),
	);
	const shown = (project: SessionProject) => project.on[activeTab]!;
	const q = query.trim().toLowerCase();
	const matching = projects.filter((project) =>
		project.name.toLowerCase().includes(q),
	);
	const count = projects.filter(shown).length;
	const set = (ids: string[], on: boolean) => {
		if (!ids.length) return;
		void api
			.setup(
				on ? "sessions-on" : "sessions-off",
				`${activeTab}|${ids.join(",")}`,
			)
			.catch(() => {});
	};
	const recent = Date.now() - 30 * DAY_MS;
	const fresh = matching.filter(
		(project) => Date.parse(project.updatedAt) >= recent,
	);
	const older = matching.filter(
		(project) => !(Date.parse(project.updatedAt) >= recent),
	);
	const row = (project: SessionProject) => (
		<div className="flex items-center gap-3 px-4 py-2.5" key={project.id}>
			<Checkbox
				checked={shown(project)}
				disabled={Boolean(ran?.working)}
				label={
					<span className="flex min-w-0 flex-1 items-center gap-2">
						<span className="min-w-0 flex-1 truncate text-sm">
							{project.name}
						</span>
						<small className="shrink-0 text-kumo-subtle">
							{ago(project.updatedAt)}
						</small>
					</span>
				}
				onCheckedChange={(checked) => set([project.id], checked)}
			/>
		</div>
	);

	return (
		<>
			<SettingsRow
				description="Save a summary of each session in the projects you choose."
				title="Show my sessions in Tedix"
			>
				<PanelToggle
					checked={anyOn}
					disabled={Boolean(ran?.working)}
					label="Show my sessions in Tedix"
					onChange={(on) =>
						void api
							.setup(on ? "sessions-on" : "sessions-off", `*|${all.join(",")}`)
							.catch(() => {})
					}
				/>
			</SettingsRow>
			<div className="grid gap-3 px-4 py-4">
				<div className="flex flex-wrap items-center gap-2">
					<SegmentedControl
						ariaLabel="Agent"
						compact
						onValueChange={(value) => setTab(value)}
						options={tools.map((tool) => ({
							value: tool,
							label: EXECUTOR_NAMES[tool] ?? tool,
						}))}
						value={activeTab}
					/>
					<SearchInput
						aria-label="Search projects"
						onChange={(event) => setQuery(event.target.value)}
						placeholder="Search projects"
						value={query}
					/>
					<span className="text-xs text-kumo-subtle">
						{count} of {projects.length}
					</span>
					<Button
						disabled={Boolean(ran?.working)}
						onClick={() =>
							set(
								matching.filter((p) => !p.on[activeTab]).map((p) => p.id),
								true,
							)
						}
						size="xs"
						variant="ghost"
					>
						All
					</Button>
					<Button
						disabled={Boolean(ran?.working)}
						onClick={() =>
							set(
								matching.filter((p) => p.on[activeTab]).map((p) => p.id),
								false,
							)
						}
						size="xs"
						variant="ghost"
					>
						None
					</Button>
				</div>
				<Surface className="max-h-72 overflow-y-auto">
					{fresh.length > 0 && older.length > 0 ? (
						<div className="px-4 pt-2 text-xs font-medium text-kumo-subtle">
							Recent
						</div>
					) : null}
					{fresh.map(row)}
					{fresh.length > 0 && older.length > 0 ? (
						<div className="px-4 pt-2 text-xs font-medium text-kumo-subtle">
							Older
						</div>
					) : null}
					{older.map(row)}
					{matching.length === 0 ? (
						<Text className="px-4 py-6" tone="secondary">
							No project matches.
						</Text>
					) : null}
				</Surface>
			</div>
		</>
	);
}

const DAY_MS = 24 * 60 * 60_000;

/* ------------------------------------------------------------------ */
/* Chat-app connection steps.                                           */

function CopyButton({
	text,
	label = "Copy",
	api,
}: {
	text: string;
	label?: string;
	api: DesktopShellApi;
}) {
	const [done, setDone] = useState(false);
	return (
		<Button
			onClick={() => {
				void api.copy(text);
				setDone(true);
				setTimeout(() => setDone(false), 1500);
			}}
			size="xs"
			variant="outline"
		>
			{done ? "Copied" : label}
		</Button>
	);
}

function ChatGptChatSteps({ api }: { api: DesktopShellApi }) {
	return (
		<ol className="m-0 grid list-decimal gap-2 pl-5 text-sm text-kumo-subtle">
			<li className="flex flex-wrap items-center gap-2">
				<span>Copy the Tedix address.</span>
				<CopyButton api={api} text={TEDIX_MCP_ADDRESS} />
			</li>
			<li className="flex flex-wrap items-center gap-2">
				<span>
					If Tedix is missing, choose + → Add custom MCP server, name it Tedix
					and paste the address.
				</span>
			</li>
			<li>
				Keep OAuth for sign-in, accept the warning, choose Create as a plugin
				and sign in to Tedix.
			</li>
		</ol>
	);
}

function ClaudeCoworkFallback({ api }: { api: DesktopShellApi }) {
	return (
		<p className="m-0 text-sm text-kumo-subtle">
			Can’t add a connector?{" "}
			<Button
				onClick={() => void api.action("save-claude-plugin")}
				size="xs"
				variant="link"
			>
				Save the plugin file
			</Button>{" "}
			and choose Add → Upload plugin in Claude.
		</p>
	);
}

/* ------------------------------------------------------------------ */
/* This Mac                                                            */

function ThisMacBody({
	state,
	api,
}: {
	state: PanelState;
	api: DesktopShellApi;
}) {
	const { status } = state;
	const serving = status.servingIndex;
	const [nameDraft, setNameDraft] = useState<string | undefined>(undefined);
	const stopped = tasksStopped(state);
	const noRunner = !status.runners.some((runner) => runner.enabled);
	const runs = status.activeRuns;
	const hasTaskHistory = status.activeTasks.length > 0 || runs > 0;
	const attention = runnerAttentionRows(
		status,
		state.app.paused,
		EXECUTOR_NAMES,
	);
	const version = versionItem(state);
	const check = checkItem(state);
	const help = setupDetails(state);
	const signIn = state.setup.steps["sign-in"];
	const organizations = state.setup.organizationProfiles;
	const accessBusy =
		state.busy ||
		Object.values(state.setup.steps).some((step) => Boolean(step.working));
	const servingOrganization = status.runners.find(
		(runner) => runner.index === serving,
	)?.organization;
	const organizationName = (id: string) =>
		organizations?.find((org) => org.id === id)?.name ?? orgName(id);
	const showAccess = state.setup.signedIn && !state.app.localWorkspace;
	const tasksRow = noRunner
		? {
				title: "This Mac does not run tasks yet",
				sub: "Sign in and enable an agent in Agents to run tasks here.",
				controls: [
					{
						label: "Computers",
						kind: "quiet" as const,
						command: { type: "openOs" as const, path: "/computers" },
						key: "open-runners",
					},
				],
			}
		: state.setup.loginRecovery || !state.setup.signedIn
			? {
					title:
						state.setup.loginRecovery?.state === "expiring"
							? "This Mac’s sign-in ends soon"
							: "Sign in again to keep running tasks",
					sub:
						state.setup.loginRecovery?.state === "expiring"
							? "Renew your sign-in in your browser to keep tasks running."
							: "Tasks wait until you sign in again in your browser.",
					tone: "warn" as const,
					controls: [
						{
							label: "Computers",
							kind: "quiet" as const,
							command: { type: "openOs" as const, path: "/computers" },
							key: "open-runners",
						},
						{
							label:
								state.setup.loginRecovery?.state === "expiring"
									? "Renew sign-in"
									: "Sign in again",
							kind: "plain" as const,
							command: { type: "setup" as const, action: "sign-in" as const },
							pending: "Signing in…",
							key: "sign-in",
							disabled: state.busy,
						},
					],
				}
			: {
					title: state.app.paused
						? "Tasks are paused"
						: stopped
							? "Tasks are not running"
							: !status.runners.some((r) => r.enabled && !r.running)
								? runs
									? `${runs} ${runs === 1 ? "task" : "tasks"} running`
									: "Ready for tasks"
								: "Starting tasks…",
					tone: stopped ? ("warn" as const) : undefined,
					sub:
						state.app.onBattery && !state.app.paused && !stopped
							? "On battery, tasks pause when you close the lid. Plug this Mac in to keep them running."
							: stopped && state.app.problem
								? state.app.problem
								: undefined,
					controls: [
						{
							label: "Computers",
							kind: "quiet" as const,
							command: { type: "openOs" as const, path: "/computers" },
							key: "open-runners",
						},
						state.app.paused || stopped
							? {
									label: state.app.paused ? "Resume" : "Restart",
									kind: "plain" as const,
									command: { type: "panel" as const, name: "restart" as const },
									pending: state.app.paused ? "Resuming…" : "Restarting…",
									key: "runners",
									disabled: state.busy,
								}
							: status.runners.some((r) => r.enabled && !r.running)
								? undefined
								: {
										label: "Pause",
										kind: "plain" as const,
										command: { type: "panel" as const, name: "pause" as const },
										pending: "Pausing…",
										key: "runners",
										disabled: state.busy,
									},
					].filter(Boolean) as PanelActionDesc[],
				};

	return (
		<>
			{(showAccess ||
				(organizations && !state.app.localWorkspace) ||
				state.openAtLogin !== undefined) && (
				<PanelGroup title="Access and startup">
					{organizations && !state.app.localWorkspace ? (
						<PanelItem
							api={api}
							title="Organizations on this Mac"
							sub={
								<span role="status">
									{signIn?.working ??
										signIn?.error ??
										(organizations.length
											? organizations.map((org) => org.name).join(", ")
											: "Sign in to an organization to enable its tasks.")}
								</span>
							}
							tone={signIn?.error ? "warn" : undefined}
							controls={[
								{
									label: "Add organization",
									kind: "plain",
									command: { type: "setup", action: "add-organization" },
									disabled: accessBusy || !state.status.cliFound,
									pending: "Waiting for browser…",
									key: "add-organization",
								},
								...(showAccess
									? [
											{
												label: "Change Tedix access",
												kind: "quiet" as const,
												command: {
													type: "setup" as const,
													action: "sign-in" as const,
												},
												disabled: accessBusy,
												pending: "Waiting for browser…",
												key: "change-tedix-access",
											},
										]
									: []),
							]}
						/>
					) : showAccess ? (
						<PanelItem
							api={api}
							title="Tedix access on this Mac"
							sub={
								<span role="status">
									{signIn?.working
										? "Finish authorizing this Mac in your browser…"
										: (signIn?.error ??
											signIn?.done ??
											"Choose which organizations and permissions this Mac can use.")}
								</span>
							}
							tone={signIn?.error ? "warn" : undefined}
							controls={[
								{
									label: "Change Tedix access",
									kind: "plain",
									command: { type: "setup", action: "sign-in" },
									disabled: state.busy || Boolean(signIn?.working),
									pending: "Waiting for browser…",
									key: "change-tedix-access",
								},
							]}
						/>
					) : null}
					{state.openAtLogin !== undefined ? (
						<SettingsRow
							description="Turned on when you enable tasks on this Mac."
							title="Open at Login"
						>
							<PanelToggle
								checked={state.openAtLogin}
								label="Open at Login"
								onChange={(on) => void api.openAtLogin(on).catch(() => {})}
							/>
						</SettingsRow>
					) : null}
				</PanelGroup>
			)}
			<PanelGroup title="Tasks on this Mac">
				{serving !== undefined ? (
					<SettingsRow
						description={
							servingOrganization && organizations
								? `The name shown for this Mac in ${organizationName(servingOrganization)}.`
								: "How this Mac is named on Machines and Work."
						}
						title="Mac name"
					>
						<Input
							aria-label="Mac name"
							className="w-48"
							maxLength={100}
							onBlur={() => {
								setNameDraft(undefined);
								void api
									.set(
										serving,
										"machineName",
										(nameDraft ?? status.machineName).trim() || undefined,
									)
									.catch(() => {});
							}}
							onChange={(event) => setNameDraft(event.target.value)}
							placeholder="Mac name"
							value={nameDraft ?? status.machineName}
						/>
					</SettingsRow>
				) : null}
				<PanelItem
					api={api}
					controls={tasksRow.controls}
					sub={tasksRow.sub}
					title={tasksRow.title}
					tone={"tone" in tasksRow ? tasksRow.tone : undefined}
				/>
				{state.taskNotifications !== undefined && api.taskNotifications ? (
					<SettingsRow
						description="When a task on this Mac finishes, fails or needs your answer, unless Tedix is the window in front."
						title="Notify about tasks"
					>
						<PanelToggle
							checked={state.taskNotifications}
							label="Notify about tasks"
							onChange={(on) =>
								void api.taskNotifications?.(on).catch(() => {})
							}
						/>
					</SettingsRow>
				) : null}
				{status.activeTasks.map((task) => (
					<PanelItem
						api={api}
						controls={[
							{
								label: "Open",
								kind: "quiet" as const,
								command: { type: "openWork" as const, itemId: task.itemId },
								key: `task:${task.itemId}`,
							},
						]}
						key={task.itemId}
						sub={runningTaskSummary(task, EXECUTOR_NAMES)}
						title={task.title ?? "Task"}
					/>
				))}
			</PanelGroup>

			<PanelGroup title="Updates and setup">
				<PanelItem
					api={api}
					controls={version.controls}
					sub={version.sub}
					title={version.title}
					tone={version.tone}
				/>
				<PanelItem
					api={api}
					controls={check.controls}
					sub={state.setup.looking ? "Looking…" : undefined}
					title={check.title}
					tone={check.tone}
				/>
				<PanelItem
					api={api}
					controls={
						[
							{
								label: "Open",
								kind: "plain",
								command: { type: "setup", action: "choose-folder" },
								pending: "Choosing…",
							},
							(state.setup.repo || state.setup.steps.folder?.error) && {
								label: "Use without a folder",
								kind: "quiet",
								command: { type: "setup", action: "clear-folder" },
							},
						].filter(Boolean) as PanelActionDesc[]
					}
					below={
						<FailNote
							api={api}
							details={state.setup.steps.folder?.details}
							error={state.setup.steps.folder?.error}
						/>
					}
					sub={
						state.setup.repo.split("/").at(-1) ||
						"Only for code tasks. Other tasks need no folder."
					}
					title="Project folder"
				/>
				<SettingsRow
					description="Open the setup checklist: sign in, connect agents, choose projects."
					title="Setup guide"
				>
					<Button
						onClick={() => void api.action("setup-window")}
						size="sm"
						variant="outline"
					>
						Open
					</Button>
				</SettingsRow>
			</PanelGroup>

			<SettingsDisclosure label="Advanced">
				{(serving !== undefined ||
					(organizations && status.runners.length > 0) ||
					attention.length > 0 ||
					hasTaskHistory) && (
					<PanelGroup title="Task details">
						{serving !== undefined ? (
							<SettingsRow
								description="Tedis are Tedix's own assistants. With this on, a tedi can change files and run commands for a task, in a work folder Tedix sets up for it on this Mac. Commands run as you, so they can reach what your Mac account can. Off: tedis can only read."
								title={
									servingOrganization && organizations
										? `Let ${organizationName(servingOrganization)} tedis edit files and run commands`
										: "Let tedis edit files and run commands"
								}
							>
								<PanelToggle
									checked={status.machineWrite}
									label="Let tedis edit files and run commands"
									onChange={(on) =>
										void api
											.set(serving, "machineWriteMode", on ? "allow" : "off")
											.catch(() => {})
									}
								/>
							</SettingsRow>
						) : null}
						{organizations &&
							status.runners.map((runner) => (
								<PanelItem
									api={api}
									key={runner.key ?? runner.index}
									title={`${organizationName(runner.organization)} · ${EXECUTOR_NAMES[runner.executor] ?? runner.executor}`}
									sub={
										!runner.enabled
											? "Off"
											: state.app.paused
												? "Paused"
												: runner.online === true
													? ["Online", claudeWeeklyUsage(runner)]
															.filter(Boolean)
															.join(" · ")
													: runner.running
														? "Waiting to connect"
														: "Offline"
									}
								/>
							))}
						{attention.map((row) => (
							<PanelItem
								api={api}
								key={row.words}
								sub={row.sub}
								title={row.title}
								tone={row.tone}
							/>
						))}
						{hasTaskHistory ? (
							<SettingsRow
								description="Every task this Mac ran, and the computers running tasks now."
								title="Task history"
							>
								<span className="flex flex-wrap justify-end gap-1.5">
									<Button
										onClick={() => void api.openOs("/computers")}
										size="sm"
										variant="outline"
									>
										Computers
									</Button>
									<Button
										onClick={() => void api.openOs("/work")}
										size="sm"
										variant="ghost"
									>
										Work
									</Button>
								</span>
							</SettingsRow>
						) : null}
					</PanelGroup>
				)}
				<PanelGroup title="Help">
					<SettingsRow title="Installed tools">
						<Button
							icon={<ArrowClockwise size={16} />}
							onClick={() => void api.setup("check").catch(() => {})}
							size="sm"
							variant="outline"
						>
							Check for tools
						</Button>
					</SettingsRow>
					<SettingsRow
						description={help.sub}
						icon={<PlugsConnected size={18} />}
						title={help.title}
					>
						<span className="flex flex-wrap justify-end gap-1.5">
							{help.controls.map((desc, index) => (
								<PanelButton
									api={api}
									desc={desc}
									key={desc.key ?? `${desc.label}:${index}`}
								/>
							))}
						</span>
					</SettingsRow>
				</PanelGroup>
				<PanelGroup title="Task assignments">
					<SettingsRow
						description="Set which agents and models handle tasks in your organization."
						title="Choose agents and models"
					>
						<Button
							onClick={() =>
								void api.openOs("/account/settings/routing").catch(() => {})
							}
							size="sm"
							variant="outline"
						>
							Edit in Settings
						</Button>
					</SettingsRow>
					{(state.setup.routing ? routingItems(state.setup.routing) : []).map(
						(item, index) => (
							<SettingsRow
								className="items-start sm:items-start"
								description={item.sub}
								key={index}
								title={
									<span className={item.plain ? "font-normal" : undefined}>
										{item.title}
									</span>
								}
							>
								{item.action ? (
									<PanelButton api={api} desc={item.action} />
								) : null}
							</SettingsRow>
						),
					)}
				</PanelGroup>
				<PanelGroup>
					<SettingsRow
						description="Chat with a model that runs on this Mac."
						title="Chat with a model on this Mac"
					>
						<Button
							onClick={() => void api.action("local-model")}
							size="sm"
							variant="outline"
						>
							Open
						</Button>
					</SettingsRow>
					<SettingsRow
						description="A self-contained sample organization to try, stored on this Mac."
						title="Try a sample organization"
					>
						<Button
							onClick={() => void api.action("local-workspace")}
							size="sm"
							variant="outline"
						>
							Open
						</Button>
					</SettingsRow>
				</PanelGroup>
				<PanelGroup title="Sessions">
					<SessionsPanel api={api} state={state} />
				</PanelGroup>
			</SettingsDisclosure>
		</>
	);
}

/* ------------------------------------------------------------------ */
/* Agents                                                              */

const AGENT_APPS = [
	["thread-host", "Thread host"],
	["chatgpt", "ChatGPT"],
	["claude", "Claude"],
	["cursor", "Cursor"],
	["antigravity", "Antigravity"],
	["devin", "Devin"],
	["opencode", "OpenCode"],
] as const;
type AgentApp = (typeof AGENT_APPS)[number][0];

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
					<span className="text-sm text-kumo-subtle">Tasks on this Mac</span>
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
					<span className="text-sm text-kumo-subtle">Tasks on this Mac</span>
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

function AgentsBody({
	state,
	api,
}: {
	state: PanelState;
	api: DesktopShellApi;
}) {
	const { groups, loose } = agentRows(state, api);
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
			<ThreadHostSetupChecklist api={api} state={state} />
			<SettingsDisclosure label="Connect more apps">
				{AGENT_APPS.map(([app, title]) => {
					const items = groups.get(app) ?? [];
					if (!items.length) return null;
					const groupTitle =
						app === "thread-host"
							? (state.setup.threadHostName ?? title)
							: title;
					return (
						<PanelGroup key={app} title={groupTitle}>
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
				{!state.setup.desktopApps.opencode &&
				!state.setup.tools.some(
					(tool) => tool.id === "opencode" && tool.found !== "absent",
				) ? (
					<PanelGroup title="Add apps">
						<SettingsRow
							description="Coding agent with shared organization models and credentials."
							icon={<Code size={18} />}
							title="OpenCode"
						>
							<Button
								onClick={() => void api.open("install-opencode")}
								size="sm"
								variant="outline"
							>
								Get OpenCode
							</Button>
						</SettingsRow>
					</PanelGroup>
				) : null}
				{!groups.size && !loose.length ? (
					<PanelGroup title="Agents">
						<SettingsRow
							description="An agent is a coding tool on this Mac that Tedix can hand code tasks to. Tedix works for everything else without one. Install Claude Code or Codex and it shows up here."
							icon={<Terminal size={18} />}
							title="None found"
						>
							<span className="flex flex-wrap justify-end gap-1.5">
								<Button
									onClick={() => void api.open("install-claude-code")}
									size="sm"
									variant="outline"
								>
									Get Claude Code
								</Button>
								<Button
									onClick={() => void api.open("install-codex")}
									size="sm"
									variant="outline"
								>
									Get Codex
								</Button>
							</span>
						</SettingsRow>
					</PanelGroup>
				) : null}
			</SettingsDisclosure>
		</>
	);
}

/* ------------------------------------------------------------------ */
/* The sections Settings shows only inside the Tedix desktop app.       */

function ThreadHostSetupChecklist({
	api,
	state,
}: {
	api: DesktopShellApi;
	state: PanelState;
}) {
	const name = state.setup.threadHostName ?? "Thread host";
	const tool = state.setup.tools.find((entry) => entry.id === "thread-host");
	const installed = Boolean(
		state.setup.desktopApps["thread-host"] || tool?.found === "found",
	);
	const connection =
		tool?.found === "found" ? toolView(state, tool, "connection") : undefined;
	const runner = tool && runnerFor(state, tool);
	const enrollment = tool && state.setup.steps[`run:${tool.executor}`];
	const tasks = tool && runner?.enabled ? toolView(state, tool) : undefined;
	const enableTasks = tool && tasksToggleCommand(state, tool, true);
	const active = Boolean(
		tool &&
		state.status.activeTasks.some((task) => task.executor === tool.executor),
	);
	const taskReady = tasks?.ready && !state.app.paused && !runner?.problem;
	let taskSummary = connection?.ready
		? `Allow Tedix to send tasks to ${name} on this Mac.`
		: `Connect ${name} first.`;
	let taskAction: PanelActionDesc | undefined;
	if (enrollment?.approval) {
		taskSummary = "Waiting for approval.";
		if (tool && enrollment.address?.startsWith("https://")) {
			taskAction = {
				label: "Open approval",
				kind: "plain",
				command: {
					type: "setup",
					action: "open-sign-in",
					id: `run:${tool.executor}`,
				},
				key: "approve-thread-host",
			};
		}
	} else if (enrollment?.working) {
		taskSummary = enrollment.working;
	} else if (runner?.enabled && state.app.paused) {
		taskSummary = "Tasks are paused on this Mac.";
	} else if (runner?.enabled && runner.problem) {
		taskSummary = summarizeRunnerProblem(runner.problem);
	} else if (taskReady) {
		taskSummary = active ? "Working on a task." : "Ready to receive tasks.";
	} else if (runner?.enabled) {
		taskSummary = tasks?.sub || "Checking the connection…";
	} else if (!enrollment?.error && connection?.ready && enableTasks) {
		taskAction = {
			label: "Enable tasks",
			kind: "plain",
			command: enableTasks,
			pending: "Enabling tasks…",
			key: "enable-thread-host",
		};
	}
	return (
		<PanelGroup title={`Set up ${name} on this Mac`}>
			<SettingsRow
				title={`Install ${name}`}
				description={
					installed
						? undefined
						: "Open the downloaded installer, then drag the app to Applications."
				}
			>
				{installed ? (
					<ReadyMark label="Installed" />
				) : state.setup.looking ? (
					<Text role="label" tone="secondary">
						Checking…
					</Text>
				) : (
					<span className="flex flex-wrap justify-end gap-1.5">
						<PanelButton api={api} desc={checkAgainDesc("Check again")} />
						<PanelButton
							api={api}
							desc={{
								label: `Download ${name}`,
								kind: "primary",
								command: { type: "open", link: "install-thread-host" },
								key: "download-thread-host",
							}}
						/>
					</span>
				)}
			</SettingsRow>
			<SettingsRow
				title={`Connect ${name} to Tedix`}
				description={
					<>
						<div>
							{connection?.working ||
								connection?.sub ||
								(connection?.ready
									? `Use this connection with the agents you open in ${name}.`
									: `Open ${name} and set up at least one provider, such as Claude or Codex.`)}
						</div>
						<FailNote
							api={api}
							error={connection?.error}
							retry={connection?.retry}
							details={connection?.details}
						/>
					</>
				}
			>
				{connection?.ready ? (
					<ReadyMark label="Connected" />
				) : connection?.action ? (
					<PanelButton api={api} desc={connection.action} />
				) : installed &&
				  !connection?.working &&
				  state.setup.desktopApps["thread-host"] ? (
					<PanelButton
						api={api}
						desc={{
							label: `Open ${name}`,
							kind: "plain",
							command: { type: "open", link: "thread-host-app" },
							key: "open-thread-host",
						}}
					/>
				) : null}
			</SettingsRow>
			<SettingsRow
				title="Run tasks on this Mac"
				description={
					<>
						<div>{taskSummary}</div>
						{!enrollment?.approval && (
							<FailNote
								api={api}
								error={enrollment?.error}
								retry={enableTasks}
								details={enrollment?.details}
							/>
						)}
					</>
				}
			>
				{taskAction ? (
					<PanelButton api={api} desc={taskAction} />
				) : taskReady && !enrollment?.approval && !enrollment?.working ? (
					<ReadyMark label={active ? "Working" : "Ready"} />
				) : null}
			</SettingsRow>
		</PanelGroup>
	);
}

/** Local settings are available only through the Desktop bridge. */
export function DesktopSettingsSections({
	section,
}: {
	section: "this-mac" | "coding-tools";
}) {
	const { api, state } = usePanelState();
	if (!api) return null;
	if (!state) return <Text tone="secondary">Reading this Mac…</Text>;
	if (section === "this-mac")
		return (
			<SettingsSection>
				<ThisMacBody api={api} state={state} />
			</SettingsSection>
		);
	return (
		<SettingsSection>
			<AgentsBody api={api} state={state} />
		</SettingsSection>
	);
}
