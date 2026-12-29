import { computer } from "@/lib/this-computer";
import { useEffect, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { KumoSelect } from "@/components/kumo/select";
import { SettingsRow } from "@/components/kumo/settings-row";
import {
	EXECUTOR_NAMES,
	orgName,
	type PanelActionDesc,
} from "@/lib/desktop-panel";
import {
	runningTaskSummary,
	summarizeRunnerProblem,
} from "@/lib/desktop-panel-runners";
import { tasksStopped } from "@/lib/desktop-panel-fixes";
import { checkItem, versionItem } from "@/lib/desktop-panel-setup";
import type {
	DesktopShellApi,
	PanelState,
	SavedBrowserSite,
} from "@/lib/desktop-shell";
import { MachineToolsPanel } from "./desktop-machine-tools";
import {
	FailNote,
	PanelGroup,
	PanelItem,
	PanelToggle,
	reportSettingFailure,
} from "./desktop-settings-panel-parts";
import { SignInLeftOut, ThisMacAccess } from "./desktop-this-mac-access";
import { ThisMacAdvanced } from "./desktop-this-mac-advanced";

const nameLabel = computer === "Mac" ? "Mac name" : "Computer name";

const TASK_ALERTS = [
	{ value: "all", label: "All task alerts" },
	{ value: "attention", label: "Needs attention only" },
	{ value: "off", label: "Off" },
];

function BrowserPermissions({ api }: { api: DesktopShellApi }) {
	const [rows, setRows] = useState<SavedBrowserSite[]>([]);
	const [error, setError] = useState(false);
	useEffect(() => {
		let live = true;
		api
			.browserPermissions?.()
			.then((list) => {
				if (live) setRows(list);
			})
			.catch(() => {
				if (live) setError(true);
			});
		return () => {
			live = false;
		};
	}, [api]);
	if (!api.browserPermissions) return null;
	return (
		<PanelGroup title="Browser permissions">
			{error && (
				<p className="px-4 py-3 type-tedix-body text-kumo-danger" role="alert">
					Couldn’t update saved permissions. Reopen Settings and try again.
				</p>
			)}
			{!rows.length && !error && (
				<p className="px-4 py-3 type-tedix-body text-kumo-subtle">
					No saved sites on this {computer}. When you share a browser tab with a
					Tedi, choose Remember for this workspace to save the site.
				</p>
			)}
			{rows.length > 0 && (
				<p className="px-4 py-3 type-tedix-body text-kumo-subtle">
					{rows.some((row) => row.covers === "actions")
						? "Each Tedi here can click, type and read on its site in a tab you share with it. Tedix still asks in the tab before a step that may send, buy, delete or give access."
						: "Each Tedi here can read and scroll on its site in a tab you share with it. Update Tedix Desktop to allow more."}
				</p>
			)}
			{rows.map((row) => (
				<SettingsRow key={row.id} title={row.name} description={row.origin}>
					<Button
						size="sm"
						variant="outline"
						aria-label={`Remove ${row.name}’s access to ${row.origin}`}
						onClick={async () => {
							try {
								setRows(await api.browserPermissions!(row.id));
								setError(false);
							} catch {
								setError(true);
							}
						}}
					>
						Remove
					</Button>
				</SettingsRow>
			))}
		</PanelGroup>
	);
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
	const version = versionItem(state);
	const check = checkItem(state);
	const organizations = state.setup.organizationProfiles;
	const servingOrganization = status.runners.find(
		(runner) => runner.index === serving,
	)?.organization;
	const organizationName = (id: string) =>
		organizations?.find((org) => org.id === id)?.name ?? orgName(id);
	const tasksRow = noRunner
		? {
				title: `Choose an app to do work on this ${computer}`,
				sub:
					state.setup.app.state === "in"
						? "In Settings → Agents, choose an app like Claude Code or Codex."
						: "Sign in, then choose an app in Settings → Agents.",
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
							? `This ${computer}’s sign-in ends soon`
							: "Sign in again to resume work",
					sub:
						state.setup.loginRecovery?.state === "expiring"
							? `Sign in again in your browser to keep working on this ${computer}.`
							: `This ${computer} can receive work after you sign in again in your browser.`,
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
						? `Work on this ${computer} is paused`
						: runnerState === "retrying"
							? "Reconnecting…"
							: runnerState === "attention"
								? `This ${computer} needs your attention`
								: runnerState === "starting"
									? "Connecting to Tedix…"
									: stopped
										? `This ${computer} can’t receive work`
										: !status.runners.some((r) => r.enabled && !r.running)
											? runs
												? `${runs} ${runs === 1 ? "task" : "tasks"} running`
												: "Ready to receive work"
											: "Connecting to Tedix…",
					tone: needsRecovery ? ("warn" as const) : undefined,
					sub:
						!state.app.paused && needsRecovery
							? `${summarizeRunnerProblem(state.app.problem ?? "")} ${runnerState === "retrying" ? "Tedix will try again automatically, or you can choose Retry now." : "Choose Retry to check again."}`
							: runnerState === "starting" && state.app.problem
								? "Tedix is reconnecting after an earlier problem."
								: state.app.onBattery && !state.app.paused && !needsRecovery
									? `On battery, tasks pause when you close the lid. Plug this ${computer} in to keep them running.`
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
									label: state.app.paused ? "Resume" : "Try again",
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

	// Check for Updates… opens this page at its answer, once the rows exist.
	useEffect(() => {
		if (location.hash === "#updates")
			document.getElementById("updates")?.scrollIntoView();
	}, []);

	return (
		<>
			<SignInLeftOut api={api} state={state} />
			<ThisMacAccess api={api} state={state} />
			<PanelGroup title={`Work on this ${computer}`}>
				{serving !== undefined ? (
					<SettingsRow
						description={
							servingOrganization && organizations
								? `The name shown for this ${computer} in ${organizationName(servingOrganization).replace(/\.$/, "")}.`
								: "The name shown in Computers and Work."
						}
						title={nameLabel}
					>
						<Input
							aria-label={nameLabel}
							className="w-48"
							maxLength={100}
							onBlur={() => {
								setNameDraft(undefined);
								const name = nameDraft?.trim();
								if (name === undefined || name === status.machineName.trim())
									return;
								reportSettingFailure(
									api.set(serving, "machineName", name || undefined),
									`Could not change the ${computer} name`,
								);
							}}
							onChange={(event) => setNameDraft(event.target.value)}
							placeholder={nameLabel}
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
						title="Couldn’t load the list of apps"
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
						description={
							computer === "Mac"
								? "Choose when to get alerts. While you’re using Tedix, requests appear in the app. If no alerts appear, allow Tedix in System Settings > Notifications."
								: "Choose when to get alerts. While you’re using Tedix, requests appear in the app. If no alerts appear, check your desktop notification settings."
						}
						title="Task notifications"
					>
						{computer === "Mac" &&
							api.macNotifications &&
							state.macNotifications &&
							state.macNotifications !== "on" && (
								<Button
									size="sm"
									variant="outline"
									onClick={() =>
										reportSettingFailure(
											api.macNotifications?.(true),
											`Could not turn on ${computer} notifications`,
										)
									}
								>
									Turn on {computer} notifications
								</Button>
							)}
						<KumoSelect
							items={TASK_ALERTS}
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
						/>
					</SettingsRow>
				) : state.taskNotifications !== undefined && api.taskNotifications ? (
					<SettingsRow
						description="Get an alert when work finishes, fails or needs your answer while you’re using another app."
						title="Task notifications"
					>
						<PanelToggle
							checked={state.taskNotifications}
							label="Task notifications"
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

			{computer === "Mac" && api.openSignInImport ? (
				<PanelGroup title="Browser sign-ins">
					<SettingsRow
						description="Bring sign-ins from Chrome, Safari or another browser into Default tabs. In a Tedi tab, choose Use my sign-ins to share the sign-in for that site."
						title="Sign-ins from another browser"
					>
						<Button
							size="sm"
							variant="outline"
							onClick={() =>
								reportSettingFailure(
									api.openSignInImport?.(),
									"Could not open the sign-in window",
								)
							}
						>
							Bring sign-ins…
						</Button>
					</SettingsRow>
				</PanelGroup>
			) : null}
			<BrowserPermissions api={api} />
			<PanelGroup id="updates" title="Updates and setup">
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

			<ThisMacAdvanced
				api={api}
				organizationName={organizationName}
				servingOrganization={servingOrganization}
				state={state}
			/>
		</>
	);
}
