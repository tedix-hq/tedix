import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { KumoSelect } from "@/components/kumo/select";
import { SettingsRow } from "@/components/kumo/settings-row";
import {
	EXECUTOR_NAMES,
	orgName,
	type PanelActionDesc,
} from "@/lib/desktop-panel";
import { runningTaskSummary } from "@/lib/desktop-panel-runners";
import { tasksStopped } from "@/lib/desktop-panel-fixes";
import { checkItem, versionItem } from "@/lib/desktop-panel-setup";
import type { DesktopShellApi, PanelState } from "@/lib/desktop-shell";
import { MachineToolsPanel } from "./desktop-machine-tools";
import {
	FailNote,
	PanelGroup,
	PanelItem,
	PanelToggle,
	reportSettingFailure,
} from "./desktop-settings-panel-parts";
import { ThisMacAccess } from "./desktop-this-mac-access";
import { ThisMacAdvanced } from "./desktop-this-mac-advanced";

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
				title: "This Mac does not run tasks yet",
				sub:
					state.setup.app.state === "in"
						? "Turn on an agent in Agents to run tasks here."
						: "Sign in and turn on an agent in Agents to run tasks here.",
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
			<ThisMacAccess api={api} state={state} />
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

			<ThisMacAdvanced
				api={api}
				organizationName={organizationName}
				servingOrganization={servingOrganization}
				state={state}
			/>
		</>
	);
}
