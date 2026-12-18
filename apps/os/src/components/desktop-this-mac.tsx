import {
	ArrowClockwise,
	ChatCircle,
	PlugsConnected,
} from "@phosphor-icons/react";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { KumoSelect } from "@/components/kumo/select";
import { SettingsRow } from "@/components/kumo/settings-row";
import { toast } from "@/components/kumo/toast";
import type { DesktopShellApi, PanelState } from "@/lib/desktop-shell";
import { errorMessage } from "@/lib/orpc-error";
import { absoluteDate } from "@/lib/time";
import {
	EXECUTOR_NAMES,
	orgName,
	person,
	type PanelActionDesc,
} from "@/lib/desktop-panel";
import {
	TEDIX_MCP_ADDRESS,
	claudeWeeklyUsage,
} from "@/lib/desktop-panel-agents";
import {
	runnerAttentionRows,
	runningTaskSummary,
} from "@/lib/desktop-panel-runners";
import {
	checkItem,
	routingItems,
	setupDetails,
	tasksStopped,
	versionItem,
} from "@/lib/desktop-panel-setup";
import { MachineToolsPanel } from "./desktop-machine-tools";
import { SessionsPanel } from "./desktop-sessions-panel";
import { MachineGrantsPanel } from "./machine-grants";
import {
	CopyButton,
	FailNote,
	PanelButton,
	PanelGroup,
	PanelItem,
	PanelToggle,
	SettingsDisclosure,
} from "./desktop-settings-panel-parts";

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
				<span className="grid size-8 place-items-center rounded-full bg-kumo-tint type-tedix-label font-semibold text-kumo-default">
					{name.slice(0, 1).toUpperCase()}
				</span>
			}
			title={name}
		/>
	);
}

/* ------------------------------------------------------------------ */
/* Chat-app connection steps.                                           */

export function ChatGptChatSteps({ api }: { api: DesktopShellApi }) {
	return (
		<ol className="m-0 grid list-decimal gap-2 pl-5 type-tedix-body text-kumo-subtle">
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

export function ClaudeCoworkFallback({ api }: { api: DesktopShellApi }) {
	return (
		<p className="m-0 type-tedix-body text-kumo-subtle">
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

/** The Mac's device link: who sees it under Computers and may revoke it. */
function LinkedMacItem({
	state,
	api,
}: {
	state: PanelState;
	api: DesktopShellApi;
}) {
	const linked = state.setup.linkedMac;
	const link = state.setup.steps["link-mac"];
	return (
		<PanelItem
			api={api}
			title={linked ? `Linked as ${linked.name}` : "Link this Mac"}
			sub={
				<span role="status">
					{link?.working ??
						link?.error ??
						(linked
							? `Linked on ${absoluteDate(linked.linkedAt)}. Revoke it under Computers in Tedix.`
							: "Link this Mac to your organization so agents can use its tools. It appears under Computers, where you can revoke it.")}
				</span>
			}
			tone={link?.error ? "warn" : undefined}
			controls={
				linked
					? [
							{
								label: "Computers",
								kind: "quiet",
								command: { type: "openOs", path: "/computers" },
								key: "linked-mac-computers",
							},
						]
					: [
							{
								label: "Link this Mac",
								kind: "plain",
								command: { type: "setup", action: "link-mac" },
								disabled: state.busy || Boolean(link?.working),
								pending: "Linking…",
								key: "link-mac",
							},
						]
			}
		/>
	);
}

function reportSettingFailure(write: Promise<void> | undefined, title: string) {
	void write?.catch((error: unknown) => {
		toast.error(title, { description: errorMessage(error, "") });
	});
}

export function ThisMacBody({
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
	const runnerState = state.app.runnerState;
	const needsRecovery =
		stopped || runnerState === "retrying" || runnerState === "attention";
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
						: runnerState === "retrying"
							? "Retrying tasks…"
							: runnerState === "attention"
								? "Tasks need your action"
								: runnerState === "starting"
									? "Starting tasks…"
									: stopped
										? "Tasks are not running"
										: !status.runners.some((r) => r.enabled && !r.running)
											? runs
												? `${runs} ${runs === 1 ? "task" : "tasks"} running`
												: "Ready for tasks"
											: "Starting tasks…",
					tone: needsRecovery ? ("warn" as const) : undefined,
					sub:
						(needsRecovery || runnerState === "starting") && state.app.problem
							? state.app.problem
							: state.app.onBattery && !state.app.paused && !needsRecovery
								? "On battery, tasks pause when you close the lid. Plug this Mac in to keep them running."
								: undefined,
					controls: [
						{
							label: "Computers",
							kind: "quiet" as const,
							command: { type: "openOs" as const, path: "/computers" },
							key: "open-runners",
						},
						state.app.paused || needsRecovery
							? {
									label: state.app.paused ? "Resume" : "Retry",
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
					{showAccess && state.setup.app.state === "in" ? (
						<LinkedMacItem api={api} state={state} />
					) : null}
					{state.openAtLogin !== undefined ? (
						<SettingsRow
							description="Turned on when you enable tasks on this Mac."
							title="Open at Login"
						>
							<PanelToggle
								checked={state.openAtLogin}
								label="Open at Login"
								onChange={(on) =>
									reportSettingFailure(
										api.openAtLogin(on),
										"Could not change Open at Login",
									)
								}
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
								const name = nameDraft?.trim();
								if (name === undefined || name === status.machineName.trim())
									return;
								reportSettingFailure(
									api.set(serving, "machineName", name || undefined),
									"Could not change the Mac name",
								);
							}}
							onChange={(event) => setNameDraft(event.target.value)}
							placeholder="Mac name"
							value={nameDraft ?? status.machineName}
						/>
					</SettingsRow>
				) : null}
				{status.runnerFileProblem ? (
					<PanelItem
						api={api}
						sub={
							<span className="break-all" role="status">
								{status.runnerFileProblem}
							</span>
						}
						title="Runner list unavailable"
						tone="warn"
					/>
				) : (
					<PanelItem
						api={api}
						controls={tasksRow.controls}
						sub={tasksRow.sub}
						title={tasksRow.title}
						tone={"tone" in tasksRow ? tasksRow.tone : undefined}
					/>
				)}
				<p
					className="type-tedix-body wrap-anywhere text-kumo-subtle empty:hidden"
					role="status"
				>
					{state.lastOutput}
				</p>
				{state.taskNotificationMode && api.taskNotifications ? (
					<SettingsRow
						description="Choose which tasks alert you. Tedix shows requests in the app while you’re using it."
						title="Task notifications"
					>
						<KumoSelect
							aria-label="Task notifications"
							value={state.taskNotificationMode}
							onValueChange={(mode) => {
								if (mode)
									reportSettingFailure(
										api.taskNotifications?.(
											mode === "attention" ? mode : mode === "all",
										),
										"Could not change task notifications",
									);
							}}
						>
							<KumoSelect.Option value="all">All task alerts</KumoSelect.Option>
							<KumoSelect.Option value="attention">
								Needs attention only
							</KumoSelect.Option>
							<KumoSelect.Option value="off">Off</KumoSelect.Option>
						</KumoSelect>
					</SettingsRow>
				) : state.taskNotifications !== undefined && api.taskNotifications ? (
					<SettingsRow
						description="When a task on this Mac finishes, fails or needs your answer, unless Tedix is the window in front."
						title="Notify about tasks"
					>
						<PanelToggle
							checked={state.taskNotifications}
							label="Notify about tasks"
							onChange={(on) =>
								reportSettingFailure(
									api.taskNotifications?.(on),
									"Could not change task notifications",
								)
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
				{state.app.updateCheckFailure && (
					<PanelItem
						api={api}
						sub={state.app.updateCheckFailure}
						title="Last update check failed"
						tone="warn"
					/>
				)}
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

			{serving !== undefined && state.setup.app.state === "in" ? (
				<MachineToolsPanel api={api} state={state} />
			) : null}

			<SettingsDisclosure label="Advanced">
				{serving !== undefined && status.machineName ? (
					<MachineGrantsPanel machine={status.machineName} />
				) : null}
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
										reportSettingFailure(
											api.set(
												serving,
												"machineWriteMode",
												on ? "allow" : "off",
											),
											"Could not change file and command permissions",
										)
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
								reportSettingFailure(
									api.openOs("/account/settings/routing"),
									"Could not open task assignment settings",
								)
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
