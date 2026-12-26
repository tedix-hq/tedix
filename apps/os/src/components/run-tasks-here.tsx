import { useQuery } from "@tanstack/react-query";
import { Link } from "@/components/kumo/link";
import { Loader } from "@/components/kumo/loader";
import { Text } from "@/components/kumo/text";
import {
	foundTools,
	namedAgentTool,
	runnerFor,
	toolView,
} from "@/lib/desktop-panel-agents";
import { tasksToggleCommand } from "@/lib/desktop-panel-fixes";
import type { DesktopShellApi, PanelState } from "@/lib/desktop-shell";
import { settingsPagePath } from "@/lib/os-settings-pages";
import { myWorkspacesDirectoryQueryOptions } from "@/lib/query-options/admin";
import { resolveOsTenant } from "@/shared/os-tenant";
import {
	isOrganizationProfile,
	usePanelState,
} from "./desktop-settings-panel-actions";
import { FailNote, PanelButton } from "./desktop-settings-panel-parts";

/**
 * On a task that waits for a computer: let an agent on this Mac take it.
 * Shows nothing outside the desktop app or when no agent here fits the task.
 */
export function RunTasksHere({ wanted }: { wanted: string }) {
	const { api, state } = usePanelState();
	if (!api || !state) return null;
	return <RunTasksButtons api={api} state={state} wanted={wanted} />;
}

function RunTasksButtons({
	api,
	state,
	wanted,
}: {
	api: DesktopShellApi;
	state: PanelState;
	wanted: string;
}) {
	const directory = useQuery(
		myWorkspacesDirectoryQueryOptions({ limit: 100, offset: 0 }),
	);
	const tools = foundTools(state)
		.filter(
			(tool) =>
				tool.found === "found" &&
				(wanted === "any-local" || tool.executor === wanted),
		)
		.map(namedAgentTool);
	if (!tools.length) return null;
	const profile = state.setup.organization;
	if (profile) {
		if (!directory.data) return null;
		const tenant = resolveOsTenant(window.location.hostname);
		const here = directory.data.data.find(
			({ org }) => "slug" in tenant && org.slug === tenant.slug,
		);
		// The button would set this Mac up for the other organization.
		if (!here || !isOrganizationProfile(profile, here.org))
			return (
				<Text tone="secondary">
					This Mac runs tasks for another organization. Choose this one in{" "}
					<Link href={settingsPagePath("coding-tools")}>Agents</Link>.
				</Text>
			);
	}
	return tools.map((tool) => {
		const view = toolView(state, tool);
		const step = state.setup.steps[`run:${tool.executor}`];
		if (step?.working)
			return (
				<div className="flex flex-wrap items-center gap-2" key={tool.id}>
					<Loader size="sm" />
					<Text tone="secondary">{view.working}</Text>
					{view.action ? <PanelButton api={api} desc={view.action} /> : null}
					{view.cancel ? (
						<PanelButton
							api={api}
							desc={{ label: "Cancel", kind: "quiet", command: view.cancel }}
						/>
					) : null}
				</div>
			);
		if (step?.error)
			return (
				<FailNote
					api={api}
					details={view.details}
					error={view.error}
					key={tool.id}
					retry={view.retry}
				/>
			);
		if (runnerFor(state, tool)?.enabled)
			return (
				<Text key={tool.id} tone="secondary">
					{tool.name} on this Mac is set to take tasks. Waiting for it to come
					online…
				</Text>
			);
		return (
			<PanelButton
				api={api}
				desc={{
					label: `Run tasks on this Mac with ${tool.name}`,
					kind: "plain",
					command: tasksToggleCommand(state, tool, true),
					pending: "Starting…",
				}}
				key={tool.id}
			/>
		);
	});
}
