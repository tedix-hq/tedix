import { computer } from "@/lib/this-computer";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { SearchInput } from "@/components/kumo/search-input";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { SettingsRow } from "@/components/kumo/settings-row";
import { Skeleton } from "@/components/kumo/skeleton";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import type {
	DesktopShellApi,
	PanelState,
	SessionProject,
} from "@/lib/desktop-shell";
import { EXECUTOR_NAMES, ago } from "@/lib/desktop-panel";
import { sessionTools } from "@/lib/desktop-panel-runners";
import { errorMessage } from "@/lib/orpc-error";
import { PanelToggle } from "./desktop-settings-panel-parts";

/* ------------------------------------------------------------------ */
/* Sessions: one main switch, a tab per tool, a searchable project list. */

export function SessionsPanel({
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
	const [captureError, setCaptureError] = useState<string>();
	const activeTab = tab && tools.includes(tab) ? tab : tools[0];
	const ran = Object.entries(setup.steps).find(([key]) =>
		key.startsWith("sessions"),
	)?.[1];

	if (!setup.signedIn)
		return (
			<Text tone="secondary">
				Sign in on this {computer} to choose projects.
			</Text>
		);
	if (!tools.length)
		return <Text tone="secondary">No agent was found on this {computer}.</Text>;
	if (!projects.length || !activeTab)
		return ran?.working ? (
			<div
				aria-label="Reading projects"
				className="grid gap-3 px-4 py-4"
				role="status"
			>
				<Skeleton className="h-5 w-3/4" />
				<Skeleton className="h-5 w-2/3" />
				<Skeleton className="h-5 w-4/5" />
			</div>
		) : (
			<Text tone="secondary">
				{ran?.error
					? `${ran.error} — try Check this ${computer} again.`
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
	const updateCapture = (ids: string[], on: boolean, tool = activeTab) => {
		if (!ids.length) return;
		setCaptureError(undefined);
		void api
			.setup(on ? "sessions-on" : "sessions-off", `${tool}|${ids.join(",")}`)
			.catch((error) =>
				setCaptureError(
					errorMessage(error, "Could not update session capture."),
				),
			);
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
						<span className="min-w-0 flex-1 truncate type-tedix-body">
							{project.name}
						</span>
						<small className="shrink-0 text-kumo-subtle">
							{ago(project.updatedAt)}
						</small>
					</span>
				}
				onCheckedChange={(checked) => updateCapture([project.id], checked)}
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
					onChange={(on) => updateCapture(all, on, "*")}
				/>
			</SettingsRow>
			<div className="grid gap-3 px-4 py-4">
				<div className="flex flex-wrap items-center gap-2">
					<SegmentedControl
						ariaLabel="Agent"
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
					<span className="type-tedix-caption text-kumo-subtle">
						{count} of {projects.length}
					</span>
					<Button
						disabled={Boolean(ran?.working)}
						onClick={() =>
							updateCapture(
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
							updateCapture(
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
				{captureError ? (
					<div role="alert">
						<Text tone="error">{captureError}</Text>
					</div>
				) : null}
				<Surface className="max-h-72 overflow-y-auto">
					{fresh.length > 0 && older.length > 0 ? (
						<div className="px-4 pt-2 type-tedix-caption font-medium text-kumo-subtle">
							Recent
						</div>
					) : null}
					{fresh.map(row)}
					{fresh.length > 0 && older.length > 0 ? (
						<div className="px-4 pt-2 type-tedix-caption font-medium text-kumo-subtle">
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
