import {
	changeDefaultCapture,
	setDefaultOrganization,
} from "./agent-context-capture";
import { changeAgentContext } from "./agent-context-change";
import { repoAt, type Repo } from "./agent-context-git";
import { readStore, WORKSPACE } from "./agent-context-store";
import {
	chatBinding,
	chatIdentity,
	checkedBinding,
	contextTarget,
	defaultContext,
	defaultTarget,
	directoryBinding,
	organizationDocument,
	ownerTarget,
	scopeOrganization,
	scopeTarget,
	selectedWork,
	type OrganizationTarget,
} from "./agent-context-targets";
import type { CredentialStoreOpts } from "./credential-store";
import {
	sessionReportingProjects,
	setSessionReporting,
} from "./session-reporting";
import { readSessionScopes, type SessionScope } from "./session-scope";
import { looksLikeUuid } from "./shared";

export interface AgentContextOptions extends CredentialStoreOpts {
	cwd?: string;
	/** null explicitly selects legacy checkout context for non-host callers. */
	sessionId?: string | null;
	/**
	 * Outside a bound repository, resolve the default organization context
	 * (see `defaultContext`). Only the prompt and decision-capture hooks ask.
	 */
	allowDefault?: boolean;
	/** Environment for TEDIX_WORKSPACE / TEDIX_ORGANIZATION (tests). */
	env?: NodeJS.ProcessEnv;
}
export interface AgentContextResult {
	organization?: string;
	mcpUrl?: string;
	status: "bound" | "unbound" | "invalid";
	workspace?: string;
	org?: string;
	projectId?: string;
	root?: string;
	workItemId?: string;
	/** `default`: no bound repository; the profile's one organization. */
	contextSource?: "selection" | "worktree" | "chat" | "default";
	contextSessionId?: string;
	preferencesWorkspaceId?: string;
	preferencesOutputId?: string;
	/** Git origin of the bound repository, for repo-scoped team lessons. */
	origin?: string;
	/** Current branch, whose words hint the task to team lessons. */
	branch?: string;
	osWorkspaceId?: string;
	contextOutputId?: string;
	decisionCapture?: boolean;
	message?: string;
	scopeRoutingHint?: boolean;
	alsoActive?: string[];
}

/** Local correlation only. Does not read the gateway or restore an Attempt credential. */
export function resolveAgentContext(
	options?: AgentContextOptions,
): AgentContextResult {
	return resolveAgentContextWithRepo(options);
}

export function resolveAgentContextWithRepo(
	options?: AgentContextOptions,
	knownRepo?: Repo,
): AgentContextResult {
	try {
		const store = readStore(options);
		const sessionId = chatIdentity(options);
		const recent = readSessionScopes(sessionId, options);
		const recentOrgs = recent.map((row) => scopeOrganization(row, options));
		const routed = recent
			.map((row) => ({ row, target: scopeTarget(row, options) }))
			.filter(
				(entry): entry is { row: SessionScope; target: OrganizationTarget } =>
					entry.target !== undefined,
			);
		let repo: Repo;
		try {
			repo = knownRepo ?? repoAt(options);
		} catch {
			if (options?.allowDefault && routed.length) {
				const call = routed[0]!;
				return {
					...defaultContext(store, options, call.target, call.row.projectId),
					scopeRoutingHint: true,
					alsoActive: [
						...new Set(recentOrgs.filter((org) => org !== call.target.org)),
					],
				};
			}
			// Outside any Git repository: the default organization, when asked.
			return options?.allowDefault
				? defaultContext(store, options, defaultTarget(store, options))
				: { status: "unbound" };
		}
		// An unbound Git repository may belong to another organization: only a
		// bound sibling with the same origin owner names it; else nothing.
		const unbound = (): AgentContextResult =>
			options?.allowDefault
				? defaultContext(store, options, ownerTarget(store, repo, options))
				: { status: "unbound" };
		const binding = store.repositories.find(
			(row) => row.commonDir === repo.commonDir,
		);
		const directory = directoryBinding(repo, options);
		const scoped =
			!directory && binding ? chatBinding(binding, repo, options) : undefined;
		// This chat's own explicit target or selected Work outranks ambient
		// call records; they only route a session that never chose.
		const held =
			scoped &&
			(scoped.targeted || selectedWork(scoped.binding, repo).workItemId)
				? scoped.binding
				: undefined;
		let active = directory ?? held;
		if (!active && routed.length) {
			const call =
				routed.find(
					(entry) =>
						entry.row.workItemId &&
						entry.row.heldUntil &&
						entry.row.heldUntil > Date.now(),
				) ?? routed[0]!;
			const target = call.target;
			const candidates = store.repositories.filter(
				(row) => row.workspace === target.workspace && row.org === target.org,
			);
			const projectId =
				call.row.projectId ??
				(candidates.length === 1 ? candidates[0]!.projectId : undefined);
			if (!projectId)
				return {
					...defaultContext(store, options, target),
					scopeRoutingHint: true,
					alsoActive: [
						...new Set(recentOrgs.filter((org) => org !== target.org)),
					],
				};
			active = {
				...repo,
				...target,
				projectId,
				selections:
					call.row.workItemId &&
					call.row.heldUntil &&
					call.row.heldUntil > Date.now()
						? [
								{
									root: repo.root,
									branch: repo.branch,
									workItemId: call.row.workItemId,
								},
							]
						: [],
				scopeRoutingHint: true,
			};
		}
		active ??= scoped?.binding;
		if (!active) return unbound();
		checkedBinding(active, repo, options);
		const preference = organizationDocument(store.preferences, active);
		const reporting = sessionReportingProjects(active, options);
		const capture =
			(!reporting ||
				reporting.some(
					(row) => row.projectId === active.projectId && row.enabled,
				)) &&
			(store.decisionCapture ?? []).some(
				(row) =>
					row.workspace === active.workspace &&
					row.org === active.org &&
					row.mcpUrl === active.mcpUrl,
			);
		const output = active.outputs?.find((row) => row.root === repo.root);
		if (
			output &&
			(output.branch !== repo.branch ||
				!looksLikeUuid(output.osWorkspaceId) ||
				!looksLikeUuid(output.contextOutputId))
		)
			throw new Error(
				"Selected shared Output branch or identifiers changed; disconnect-output or connect-output explicitly",
			);
		return {
			status: "bound",
			workspace: active.workspace,
			org: active.org,
			...(active.organization ? { organization: active.organization } : {}),
			mcpUrl: active.mcpUrl,
			projectId: active.projectId,
			root: repo.root,
			...(repo.origin ? { origin: repo.origin } : {}),
			...(repo.branch ? { branch: repo.branch } : {}),
			...(preference
				? {
						preferencesWorkspaceId: preference.osWorkspaceId,
						preferencesOutputId: preference.contextOutputId,
					}
				: {}),
			...selectedWork(active, repo),
			...(capture ? { decisionCapture: true } : {}),
			...(active.scopeRoutingHint ? { scopeRoutingHint: true } : {}),
			alsoActive: [...new Set(recentOrgs.filter((org) => org !== active.org))],
			...(scoped?.sessionId
				? {
						contextSessionId: scoped!.sessionId,
						...(active.selections.length
							? { contextSource: "chat" as const }
							: {}),
					}
				: {}),
			...(output
				? {
						osWorkspaceId: output.osWorkspaceId,
						contextOutputId: output.contextOutputId,
					}
				: {}),
		};
	} catch (error) {
		return {
			status: "invalid",
			message:
				error instanceof Error
					? error.message
					: "Local context could not be read",
		};
	}
}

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
