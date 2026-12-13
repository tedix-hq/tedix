import { normalizeGitOrigin, repoAt, type Repo } from "./agent-context-git";
import { readStore } from "./agent-context-store";
import {
	chatBinding,
	chatIdentity,
	checkedBinding,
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
import { sessionReportingProjects } from "./session-reporting";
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
				? defaultContext(
						store,
						options,
						ownerTarget(store, repo, normalizeGitOrigin, options),
					)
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
