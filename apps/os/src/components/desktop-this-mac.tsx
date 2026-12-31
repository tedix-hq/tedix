import { computer } from "@/lib/this-computer";
import { germanCopy } from "@/shared/os-copy-de";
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
		<PanelGroup
			title={germanCopy("Browser permissions", "Browser-Berechtigungen")}
		>
			{error && (
				<p className="px-4 py-3 type-tedix-body text-kumo-danger" role="alert">
					{germanCopy(
						"Couldn’t update saved permissions. Reopen Settings and try again.",
						"Die gespeicherten Berechtigungen konnten nicht geändert werden. Öffne die Einstellungen erneut und versuche es noch einmal.",
					)}
				</p>
			)}
			{!rows.length && !error && (
				<p className="px-4 py-3 type-tedix-body text-kumo-subtle">
					{germanCopy(
						`No saved sites on this ${computer}. When you share a browser tab with a Tedi, choose Remember for this workspace to save the site.`,
						"Auf diesem Gerät sind keine Websites gespeichert. Wenn du einen Browser-Tab mit einem Tedi teilst, wähle „Für diesen Arbeitsbereich merken“, um die Website zu speichern.",
					)}
				</p>
			)}
			{rows.length > 0 && (
				<p className="px-4 py-3 type-tedix-body text-kumo-subtle">
					{rows.some((row) => row.covers === "actions")
						? germanCopy(
								"Each Tedi here can click, type and read on its site in a tab you share with it. Tedix still asks in the tab before a step that may send, buy, delete or give access.",
								"Jeder Tedi hier darf auf seiner Website in einem mit ihm geteilten Tab klicken, tippen und lesen. Tedix fragt weiterhin im Tab nach, bevor etwas gesendet, gekauft, gelöscht oder freigegeben werden kann.",
							)
						: germanCopy(
								"Each Tedi here can read and scroll on its site in a tab you share with it. Update Tedix Desktop to allow more.",
								"Jeder Tedi hier darf auf seiner Website in einem mit ihm geteilten Tab lesen und scrollen. Aktualisiere Tedix Desktop für weitere Berechtigungen.",
							)}
				</p>
			)}
			{rows.map((row) => (
				<SettingsRow key={row.id} title={row.name} description={row.origin}>
					<Button
						size="sm"
						variant="outline"
						aria-label={germanCopy(
							`Remove ${row.name}’s access to ${row.origin}`,
							`${row.name} den Zugriff auf ${row.origin} entziehen`,
						)}
						onClick={async () => {
							try {
								setRows(await api.browserPermissions!(row.id));
								setError(false);
							} catch {
								setError(true);
							}
						}}
					>
						{germanCopy("Remove", "Entfernen")}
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

	const nameLabel =
		computer === "Mac"
			? germanCopy("Mac name", "Name des Mac")
			: germanCopy("Computer name", "Name des Computers");
	return (
		<>
			<SignInLeftOut api={api} state={state} />
			<ThisMacAccess api={api} state={state} />
			<PanelGroup
				title={germanCopy(
					`Work on this ${computer}`,
					"Aufgaben auf diesem Gerät",
				)}
			>
				{serving !== undefined ? (
					<SettingsRow
						description={
							servingOrganization && organizations
								? germanCopy(
										`The name shown for this ${computer} in ${organizationName(servingOrganization).replace(/\.$/, "")}.`,
										`So wird dieses Gerät in „${organizationName(servingOrganization)}“ angezeigt.`,
									)
								: germanCopy(
										"The name shown in Computers and Work.",
										"Dieser Name erscheint unter „Computer“ und „Aufgaben“.",
									)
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
						title={germanCopy(
							"Couldn’t load the list of apps",
							"Die App-Liste konnte nicht geladen werden",
						)}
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
								? germanCopy(
										"Choose when to get alerts. While you’re using Tedix, requests appear in the app. If no alerts appear, allow Tedix in System Settings > Notifications.",
										"Wähle, wann du Meldungen erhältst. Solange du Tedix nutzt, erscheinen Anfragen in der App. Wenn keine Meldungen erscheinen, erlaube Tedix unter „Systemeinstellungen → Mitteilungen“.",
									)
								: germanCopy(
										"Choose when to get alerts. While you’re using Tedix, requests appear in the app. If no alerts appear, check your desktop notification settings.",
										"Wähle, wann du Meldungen erhältst. Solange du Tedix nutzt, erscheinen Anfragen in der App. Wenn keine Meldungen erscheinen, prüfe die Benachrichtigungseinstellungen deines Computers.",
									)
						}
						title={germanCopy("Task notifications", "Aufgabenmeldungen")}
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
									{germanCopy(
										`Turn on ${computer} notifications`,
										"Mitteilungen auf dem Mac aktivieren",
									)}
								</Button>
							)}
						<KumoSelect
							items={[
								{
									value: "all",
									label: germanCopy(
										"All task alerts",
										"Alle Aufgabenmeldungen",
									),
								},
								{
									value: "attention",
									label: germanCopy(
										"Needs attention only",
										"Nur bei Handlungsbedarf",
									),
								},
								{ value: "off", label: germanCopy("Off", "Aus") },
							]}
							aria-label={germanCopy("Task notifications", "Aufgabenmeldungen")}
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
						description={germanCopy(
							"Get an alert when work finishes, fails or needs your answer while you’re using another app.",
							"Erhalte eine Meldung, wenn eine Aufgabe abgeschlossen wird, fehlschlägt oder deine Antwort braucht, während du eine andere App nutzt.",
						)}
						title={germanCopy("Task notifications", "Aufgabenmeldungen")}
					>
						<PanelToggle
							checked={state.taskNotifications}
							label={germanCopy("Task notifications", "Aufgabenmeldungen")}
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
								label: germanCopy("Open", "Öffnen"),
								kind: "quiet" as const,
								command: { type: "openWork" as const, itemId: task.itemId },
								key: `task:${task.itemId}`,
							},
						]}
						key={task.itemId}
						sub={runningTaskSummary(task, EXECUTOR_NAMES)}
						title={task.title ?? germanCopy("Task", "Aufgabe")}
					/>
				))}
			</PanelGroup>

			{computer === "Mac" && api.openSignInImport ? (
				<PanelGroup
					title={germanCopy("Browser sign-ins", "Browser-Anmeldungen")}
				>
					<SettingsRow
						description={germanCopy(
							"Bring sign-ins from Chrome, Safari or another browser into Default tabs. In a Tedi tab, choose Use my sign-ins to share the sign-in for that site.",
							"Übernimm Anmeldungen aus Chrome, Safari oder einem anderen Browser in Standard-Tabs. Wähle in einem Tedi-Tab „Meine Anmeldungen verwenden“, um die Anmeldung für diese Website zu teilen.",
						)}
						title={germanCopy(
							"Sign-ins from another browser",
							"Anmeldungen aus einem anderen Browser",
						)}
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
							{germanCopy("Bring sign-ins…", "Anmeldungen übernehmen …")}
						</Button>
					</SettingsRow>
				</PanelGroup>
			) : null}
			<BrowserPermissions api={api} />
			<PanelGroup
				id="updates"
				title={germanCopy("Updates and setup", "Updates und Einrichtung")}
			>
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
						title={germanCopy(
							"Last update check failed",
							"Letzte Suche nach Updates fehlgeschlagen",
						)}
						tone="warn"
					/>
				)}
				<PanelItem
					api={api}
					controls={check.controls}
					sub={
						state.setup.looking
							? germanCopy("Looking…", "Suche läuft …")
							: undefined
					}
					title={check.title}
					tone={check.tone}
				/>
				<PanelItem
					api={api}
					controls={
						[
							{
								label: germanCopy("Open", "Öffnen"),
								kind: "plain",
								command: { type: "setup", action: "choose-folder" },
								pending: germanCopy("Choosing…", "Auswahl läuft …"),
							},
							(state.setup.repo || state.setup.steps.folder?.error) && {
								label: germanCopy(
									"Use without a folder",
									"Ohne Ordner verwenden",
								),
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
						germanCopy(
							"Only for code tasks. Other tasks need no folder.",
							"Nur für Programmieraufgaben. Andere Aufgaben brauchen keinen Ordner.",
						)
					}
					title={germanCopy("Project folder", "Projektordner")}
				/>
				<SettingsRow
					description={germanCopy(
						"Open the setup checklist: sign in, connect agents, choose projects.",
						"Öffne die Einrichtungsliste: anmelden, Agenten verbinden und Projekte auswählen.",
					)}
					title={germanCopy("Setup guide", "Einrichtungshilfe")}
				>
					<Button
						onClick={() => void api.action("setup-window")}
						size="sm"
						variant="outline"
					>
						{germanCopy("Open", "Öffnen")}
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
