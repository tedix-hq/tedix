import {
	changeDefaultCapture,
	setDefaultOrganization,
} from "./agent-context-capture";
import { changeAgentContext } from "./agent-context-change";
import { resolveAgentContext, type AgentContextOptions } from "./agent-context";
import { readStore, WORKSPACE } from "./agent-context-store";
import { contextTarget } from "./agent-context-targets";
import {
	sessionReportingProjects,
	setSessionReporting,
} from "./session-reporting";

export const agentContextUsage = `Local opt-in Tedix session context

  tedix setup agents context bind --workspace <profile> [--organization <selected ID>] --project <UUID>
  tedix setup agents context connect --workspace <profile> [--organization <selected ID>] --project <UUID> [--session <native chat id>]
  tedix setup agents context select <Work Item UUID>
  tedix setup agents context clear
  tedix setup agents context connect-output --os-workspace <UUID> --output <UUID>
  tedix setup agents context connect-preferences --os-workspace <UUID> --output <UUID>
  tedix setup agents context disconnect-preferences
  tedix setup agents context enable-decision-capture [--project <UUID>]
  tedix setup agents context disable-decision-capture [--organization-wide]
  tedix setup agents context set-default-organization <selected ID or slug> [--workspace <profile>]
  tedix setup agents context set-default-organization --clear
  tedix setup agents context disconnect-output
  tedix setup agents context session-reporting --state on|off|show --workspace <profile> [--organization <ID>] [--project <UUID>[,<UUID>…]] [--harness claude-code|codex|cursor|antigravity|devin|opencode] --json
  tedix setup agents context show [--json] [--allow-default]
  tedix setup agents context unbind

Run in the repository, or pass --directory <path>. Select/clear/connect-output/
disconnect-output/show accept --session <native chat id>; the Codex, Claude Code or Devin
session identity in the environment is used automatically. Connect profiles require an exact consent-selected
organization ID from auth status. connect pins the profile, organization and project
for this chat only; it does not retarget the repository or sibling chats. Clear Work
and disconnect-output before changing a chat target. Live ownership is checked by
the hooks, not by this local connection. Chat choices remain separate in a shared checkout.
Once a checkout has chat choices, missing identity cannot inherit checkout choices.
Binding enables read-only
context in its Git worktrees. Governed worktree markers select their Work Item;
other checkouts use an explicit selection scoped to the current branch.
connect-output selects a read-only shared document for this checkout and branch,
without changing Work selection or sibling worktrees. Its ownership is verified
by the prompt hook at read time; local selection alone verifies no live access.
connect-preferences selects one organization-wide working-preferences document
that every chat of this profile and organization reads next to its task context,
under the same checks. Team lessons need no selection: each bound chat reads the
organization's approved lessons for this repository from Tedix memory: lessons
for everyone in the organization plus your own personal ones.
Outside any Git repository (any folder, non-coding work included), the prompt
and capture hooks use the default organization: TEDIX_WORKSPACE or the current
profile, and TEDIX_ORGANIZATION or that profile's only organization. A profile
with several organizations uses the one saved by set-default-organization
(which also pins its profile); it must still be selected in that profile's
login at each use, else the hooks stay idle. A repository binding always wins.
With several selectable organizations and none chosen they stay idle; they never
guess. There, lessons carry no repository, and decision capture runs only when
the organization opted in and has one project inbox: the one its bound
repositories share, or the --project given to enable-decision-capture run
outside a repository. Inside an unbound Git repository the default never
applies: the hooks use the organization of the other bound repositories with
the same origin owner (host/owner) when they all share one, else stay idle.
show --allow-default prints that resolution.
enable-decision-capture opts this profile and organization into recording each
finished agent turn and the reply that follows as an Interaction addressed to you
in its project inbox. Decision capture sends conversation text;
disable-decision-capture stops it for every bound repository of that organization,
so while other repositories of it are bound it refuses without --organization-wide.
unbind revokes the local opt-in for all worktrees of this repository and keeps the
organization's decision-capture opt-in for its other repositories.
session-reporting is the non-interactive desktop setting: --state on or off needs
--project (one or more, comma-separated) and writes per-project status and capture
choices in agent-status.json; --harness limits the choice to one coding tool's sessions.
On also saves this default organization and enables decision capture. Managed
projects restrict the organization opt-in; off stops only the chosen project.
With several projects on, a session needs its own project context; no inbox is guessed.
show states whether decision capture is on or off.
These commands do not grant execution authority; only decision capture changes Tedix records.
`;

export function runAgentContext(
	args: string[],
	options?: AgentContextOptions,
): number {
	if (!args.length || args[0] === "--help" || args[0] === "-h") {
		console.log(agentContextUsage);
		return 0;
	}
	const action = args[0];
	if (action === "session-reporting") {
		const values: Record<string, string> = {};
		for (let i = 1; i < args.length; i++) {
			if (args[i] === "--json") continue;
			const key = args[i]!;
			const value = args[++i];
			if (
				![
					"--state",
					"--workspace",
					"--organization",
					"--project",
					"--harness",
				].includes(key) ||
				values[key] ||
				!value ||
				value.startsWith("--")
			)
				throw new Error(
					`Unknown, duplicate or missing session reporting option: ${key}`,
				);
			values[key] = value;
		}
		const state = values["--state"];
		const workspace = values["--workspace"];
		if (
			!workspace ||
			!WORKSPACE.test(workspace) ||
			!["on", "off", "show"].includes(state ?? "")
		)
			throw new Error(
				"Session reporting requires --workspace <profile> and --state on|off|show",
			);
		const target = {
			workspace,
			...contextTarget(workspace, values["--organization"], options),
		};
		const projects =
			state === "show"
				? (sessionReportingProjects(target, options) ?? [])
				: setSessionReporting(
						target,
						(values["--project"] ?? "").split(","),
						state === "on",
						options,
						values["--harness"],
					);
		if (state === "on") {
			setDefaultOrganization(target.org, workspace, options);
			changeDefaultCapture(true, values["--project"]?.split(",")[0], false, {
				...options,
				env: {
					...options?.env,
					TEDIX_WORKSPACE: workspace,
					TEDIX_ORGANIZATION: target.org,
				},
			});
		}
		const captureEnabled = (readStore(options).decisionCapture ?? []).some(
			(row) =>
				row.workspace === target.workspace &&
				row.org === target.org &&
				row.mcpUrl === target.mcpUrl,
		);
		console.log(
			JSON.stringify({
				projects: projects.map((row) => ({
					...row,
					enabled: row.enabled && captureEnabled,
				})),
			}),
		);
		return 0;
	}
	if (
		![
			"bind",
			"connect",
			"show",
			"select",
			"clear",
			"unbind",
			"connect-output",
			"disconnect-output",
			"connect-preferences",
			"disconnect-preferences",
			"enable-decision-capture",
			"disable-decision-capture",
			"set-default-organization",
		].includes(action!)
	)
		throw new Error("Unknown context action; use setup agents context --help");
	const values: Record<string, string> = {};
	let json = false;
	let allowDefault = false;
	let clearDefault = false;
	let organizationWide = false;
	for (let i = 1; i < args.length; i++) {
		const arg = args[i]!;
		if (
			arg === "--organization-wide" &&
			action === "disable-decision-capture" &&
			!organizationWide
		) {
			organizationWide = true;
			continue;
		}
		if (action === "set-default-organization") {
			if (arg === "--clear" && !clearDefault) {
				clearDefault = true;
				continue;
			}
			if (i === 1 && !arg.startsWith("--")) {
				values.organization = arg;
				continue;
			}
		}
		if (arg === "--json" && !json) {
			json = true;
			continue;
		}
		if (arg === "--allow-default" && action === "show" && !allowDefault) {
			allowDefault = true;
			continue;
		}
		if (action === "select" && i === 1 && !arg.startsWith("--")) {
			values.workItemId = arg;
			continue;
		}
		const key = (
			{
				"--workspace": "workspace",
				"--organization": "organization",
				"--project": "projectId",
				"--directory": "cwd",
				"--session": "sessionId",
				"--os-workspace": "osWorkspaceId",
				"--output": "contextOutputId",
			} as Record<string, string>
		)[arg];
		const value = args[++i];
		if (!key || values[key] || !value || value.startsWith("--"))
			throw new Error(`Unknown, duplicate or missing context option: ${arg}`);
		if (
			["osWorkspaceId", "contextOutputId"].includes(key)
				? !["connect-output", "connect-preferences"].includes(action!)
				: !["cwd", "sessionId"].includes(key) &&
					!["bind", "connect"].includes(action!) &&
					!(key === "projectId" && action === "enable-decision-capture") &&
					!(key === "workspace" && action === "set-default-organization")
		)
			throw new Error(`${arg} applies only to context bind or connect-output`);
		values[key] = value;
	}
	if (values.sessionId && ["bind", "unbind"].includes(action!))
		throw new Error(
			"--session selects chat context, not the repository binding",
		);
	const opts = {
		...options,
		...(values.cwd ? { cwd: values.cwd } : {}),
		...(values.sessionId ? { sessionId: values.sessionId } : {}),
		...(allowDefault ? { allowDefault } : {}),
	};
	if (
		action === "set-default-organization" &&
		clearDefault === Boolean(values.organization)
	)
		throw new Error(
			"set-default-organization takes one organization ID or slug, or --clear",
		);
	if (action === "set-default-organization" && clearDefault && values.workspace)
		throw new Error("--clear removes the one saved default; omit --workspace");
	const result =
		action === "show"
			? resolveAgentContext(opts)
			: action === "set-default-organization"
				? setDefaultOrganization(
						clearDefault ? undefined : values.organization,
						values.workspace,
						opts,
					)
				: changeAgentContext(
						action as
							| "bind"
							| "connect"
							| "select"
							| "clear"
							| "unbind"
							| "connect-output"
							| "disconnect-output"
							| "connect-preferences"
							| "disconnect-preferences"
							| "enable-decision-capture"
							| "disable-decision-capture",
						{ ...values, ...(organizationWide ? { organizationWide } : {}) },
						opts,
					);
	console.log(
		json
			? JSON.stringify(result)
			: result.contextSource === "default"
				? `Outside a bound repository: organization ${result.org} on profile ${result.workspace}; ${result.decisionCapture ? `decision capture on, project ${result.projectId}` : "decision capture off"}. Repository bindings still win.`
				: action === "set-default-organization" && result.status === "unbound"
					? "No default organization resolves; sessions outside a bound repository stay idle."
					: result.status === "bound"
						? `Bound ${result.root} to ${result.workspace}, project ${result.projectId}.\n${result.workItemId ? `Selected Work: ${result.workItemId} (${result.contextSource})` : "No selected Work; use context select or a governed worktree."}\n${result.decisionCapture ? `Decision capture: on for organization ${result.org}.` : `Decision capture: OFF for organization ${result.org}; no turns or replies are recorded. Turn it on with setup agents context enable-decision-capture.`}`
						: (result.message ??
							"Repository context is unbound; Tedix preflight stays idle."),
	);
	return result.status === "invalid" && !json ? 1 : 0;
}
