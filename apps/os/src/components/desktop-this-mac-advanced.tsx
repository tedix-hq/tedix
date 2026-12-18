import { ArrowClockwise, PlugsConnected } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import { SettingsRow } from "@/components/kumo/settings-row";
import { EXECUTOR_NAMES } from "@/lib/desktop-panel";
import { claudeWeeklyUsage } from "@/lib/desktop-panel-agents";
import { runnerAttentionRows } from "@/lib/desktop-panel-runners";
import { routingItems, setupDetails } from "@/lib/desktop-panel-setup";
import type { DesktopShellApi, PanelState } from "@/lib/desktop-shell";
import { SessionsPanel } from "./desktop-sessions-panel";
import {
	PanelButton,
	PanelGroup,
	PanelItem,
	PanelToggle,
	reportSettingFailure,
	SettingsDisclosure,
} from "./desktop-settings-panel-parts";
import { MachineGrantsPanel } from "./machine-grants";

export function ThisMacAdvanced({
	state,
	api,
	servingOrganization,
	organizationName,
}: {
	state: PanelState;
	api: DesktopShellApi;
	servingOrganization: string | undefined;
	organizationName: (id: string) => string;
}) {
	const { status } = state;
	const serving = status.servingIndex;
	const organizations = state.setup.organizationProfiles;
	const hasTaskHistory = status.activeTasks.length > 0 || status.activeRuns > 0;
	const attention = runnerAttentionRows(
		status,
		state.app.paused,
		EXECUTOR_NAMES,
	);
	const help = setupDetails(state);

	return (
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
										api.set(serving, "machineWriteMode", on ? "allow" : "off"),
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
	);
}
