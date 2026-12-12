import { isHostSessionId } from "@tedix/api-contract/utils/host-session-id";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentContextOptions, AgentContextResult } from "./agent-context";
import { normalizeGitOrigin, type Repo } from "./agent-context-git";
import {
	pinnedDefault,
	readStore,
	WORKSPACE,
	type AgentContextStore as Store,
	type Binding,
	type ContextTarget,
	type PreferenceSelection,
} from "./agent-context-store";
import { readWorkspaceCredentials } from "./credential-store";
import { nearestHostHarness } from "./host-ancestry";
import { isMultiOrganizationMcpUrl } from "./oauth-scope-selection";
import {
	cliTargetError,
	resolveCliSelectors,
	resolveCliTarget,
} from "./organization-target";
import { sessionReportingProjects } from "./session-reporting";
import type { SessionScope } from "./session-scope";
import { looksLikeUuid } from "./shared";

export function checkedBinding(
	binding: Binding,
	repo: Repo,
	options?: AgentContextOptions,
): void {
	if (
		!WORKSPACE.test(binding.workspace) ||
		!looksLikeUuid(binding.projectId) ||
		!Array.isArray(binding.selections) ||
		(binding.outputs !== undefined && !Array.isArray(binding.outputs)) ||
		(binding.chats !== undefined && !Array.isArray(binding.chats))
	)
		throw new Error("Invalid local repository binding");
	if (binding.origin !== repo.origin)
		throw new Error(
			"Repository origin changed; bind the intended repository explicitly",
		);
	const target = contextTarget(
		binding.workspace,
		binding.organization,
		options,
		binding.scopeRoutingHint,
	);
	if (target.org !== binding.org || target.mcpUrl !== binding.mcpUrl)
		throw new Error(
			"Bound organization profile changed or disappeared; bind the intended profile explicitly",
		);
}
export function contextTarget(
	workspace: string,
	organization: string | undefined,
	options?: AgentContextOptions,
	routingHint = false,
	allowDefault = false,
): Pick<ContextTarget, "org" | "mcpUrl" | "organization"> {
	const profile = readWorkspaceCredentials(workspace, options);
	if (!profile?.mcpUrl)
		throw new Error("Choose a saved profile; run tedix auth status first");
	const url = new URL(profile.mcpUrl);
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.hash ||
		url.pathname !== "/mcp"
	)
		throw new Error("The profile must name an authenticated HTTPS MCP gateway");
	const multi = isMultiOrganizationMcpUrl(profile.mcpUrl);
	if (multi && !organization && !allowDefault)
		throw cliTargetError(
			"A Connect repository binding needs an explicit selected ID.",
		);
	const target = resolveCliTarget(
		{
			url: profile.mcpUrl,
			command: "context",
			workspace,
			organization,
			environmentOrganization: "",
			accessToken: profile.oauthTokens?.access_token,
			localBinding: routingHint ? "routing-hint" : "selected",
			tenantOrganization: multi ? undefined : profile.org,
		},
		options,
	);
	if (!target.organization)
		throw cliTargetError("The saved profile has no organization.");
	return {
		org: target.organization,
		mcpUrl: profile.mcpUrl,
		...(multi ? { organization: target.organization } : {}),
	};
}

export function selectedWork(
	binding: Binding,
	repo: Repo,
): Pick<AgentContextResult, "workItemId" | "contextSource"> {
	const selected = binding.selections.find((row) => row.root === repo.root);
	if (
		selected &&
		(!repo.branch ||
			selected.branch !== repo.branch ||
			!looksLikeUuid(selected.workItemId))
	)
		throw new Error(
			"Selected Work branch changed; clear or select the intended Work explicitly",
		);
	const path = `${repo.root}.tedix.json`;
	if (!binding.scopeRoutingHint && existsSync(path)) {
		const marker = JSON.parse(readFileSync(path, "utf8")) as {
			version?: number;
			branch?: string;
			workItemId?: string;
		};
		if (
			marker.version !== 1 ||
			!repo.branch ||
			marker.branch !== repo.branch ||
			!marker.workItemId ||
			!looksLikeUuid(marker.workItemId)
		)
			throw new Error(
				"Worktree marker does not match the current branch; inspect it before selecting Work",
			);
		if (selected && selected.workItemId !== marker.workItemId)
			throw new Error(
				"Selected Work conflicts with the governed worktree marker",
			);
		return { workItemId: marker.workItemId, contextSource: "worktree" };
	}
	return selected
		? { workItemId: selected.workItemId, contextSource: "selection" }
		: {};
}

export function chatIdentity(
	options?: AgentContextOptions,
): string | undefined {
	if (options?.sessionId === null) return undefined;
	if (options?.sessionId !== undefined) {
		if (!isHostSessionId(options.sessionId))
			throw new Error("--session requires a native chat id");
		return options.sessionId.toLowerCase();
	}
	// One chat per process: a Codex chat id and a Claude Code session id that
	// disagree mean the environment leaked from another host. A launched child
	// inherits its launcher's id; the nearer host in the process tree owns this
	// process. Without that proof, fail closed.
	const byHost = {
		codex: hostIds([process.env.CODEX_SESSION_ID, process.env.CODEX_THREAD_ID]),
		"claude-code": hostIds([process.env.CLAUDE_CODE_SESSION_ID]),
		devin: hostIds([process.env.DEVIN_SESSION_ID]),
	};
	const ids = Object.values(byHost).flat();
	const invalid = ids.some((id) => !isHostSessionId(id));
	if (!invalid && new Set(ids).size > 1) {
		const host = nearestHostHarness();
		const own = host ? new Set(byHost[host]) : new Set<string>();
		if (own.size === 1 && !byHost.devin.length) return [...own][0];
	}
	if (invalid || new Set(ids).size > 1)
		throw new Error(
			"Chat identity is invalid or conflicting; verify the current chat before selecting context",
		);
	return ids[0];
}

function hostIds(values: Array<string | undefined>): string[] {
	return values
		.map((id) => id?.trim())
		.filter((id): id is string => Boolean(id))
		.map((id) => id.toLowerCase());
}
export function chatBinding(
	binding: Binding,
	repo: Repo,
	options?: AgentContextOptions,
): { binding: Binding; sessionId?: string; targeted?: boolean } {
	const sessionId = chatIdentity(options);
	const rows = (binding.chats ?? []).filter((row) => row.root === repo.root);
	if (!rows.length) return { binding };
	if (!sessionId)
		throw new Error(
			"Chat-scoped context requires the current chat identity (Codex chat or Claude Code session); no checkout selection was inherited",
		);
	const matches = rows.filter(
		(row) => row.sessionId.toLowerCase() === sessionId,
	);
	if (matches.length > 1)
		throw new Error("Duplicate chat context; inspect the local context store");
	const row = matches[0];
	if (
		row &&
		(row.branch !== repo.branch ||
			(row.target !== undefined &&
				(!row.target ||
					!WORKSPACE.test(row.target.workspace ?? "") ||
					!looksLikeUuid(row.target.projectId ?? "") ||
					typeof row.target.org !== "string" ||
					!row.target.org ||
					typeof row.target.mcpUrl !== "string" ||
					!row.target.mcpUrl)) ||
			!isHostSessionId(row.sessionId) ||
			(row.workItemId !== undefined && !looksLikeUuid(row.workItemId)) ||
			Boolean(row.osWorkspaceId) !== Boolean(row.contextOutputId) ||
			(row.osWorkspaceId !== undefined &&
				(!looksLikeUuid(row.osWorkspaceId) ||
					!looksLikeUuid(row.contextOutputId!))))
	)
		throw new Error(
			"Chat context branch or identifiers changed; select the intended context explicitly",
		);
	return {
		sessionId,
		targeted: row?.target !== undefined,
		binding: {
			...binding,
			...row?.target,
			organization: row?.target
				? row.target.organization
				: binding.organization,
			selections: row?.workItemId
				? [{ root: repo.root, branch: repo.branch, workItemId: row.workItemId }]
				: [],
			outputs: row?.contextOutputId
				? [
						{
							root: repo.root,
							branch: repo.branch,
							osWorkspaceId: row.osWorkspaceId!,
							contextOutputId: row.contextOutputId,
						},
					]
				: [],
		},
	};
}

/** The one organization-wide document of a kind for this profile, if selected. */
export function organizationDocument(
	rows: PreferenceSelection[] | undefined,
	active: Omit<ContextTarget, "projectId">,
): PreferenceSelection | undefined {
	const matches = (rows ?? []).filter(
		(row) =>
			row.workspace === active.workspace &&
			row.org === active.org &&
			row.mcpUrl === active.mcpUrl,
	);
	if (
		matches.length > 1 ||
		matches.some(
			(row) =>
				!looksLikeUuid(row.osWorkspaceId) ||
				!looksLikeUuid(row.contextOutputId),
		)
	)
		throw new Error(
			"Invalid organization document selection; reconnect preferences explicitly",
		);
	return matches[0];
}

/**
 * The profile and organization a session outside any bound repository works
 * in: TEDIX_WORKSPACE, else the saved default's profile, else the current
 * profile; and TEDIX_ORGANIZATION, else the saved default organization (for
 * that profile), else the profile's only organization. Several selectable
 * organizations and none chosen, or a choice the profile no longer serves, is
 * no target: never a guess.
 */
export function defaultTarget(
	store: Store,
	options?: AgentContextOptions,
	selectors?: { workspace?: string; organization?: string },
): Omit<ContextTarget, "projectId"> | undefined {
	const pinned = pinnedDefault(store);
	const { workspace, organization } = resolveCliSelectors(selectors, {
		...options,
		preferredWorkspace: pinned?.workspace,
		fallbackWorkspace: "",
	});
	if (!WORKSPACE.test(workspace)) return undefined;
	try {
		return {
			workspace,
			...contextTarget(
				workspace,
				organization ??
					(pinned?.workspace === workspace ? pinned.organization : undefined),
				options,
				false,
				true,
			),
		};
	} catch {
		return undefined;
	}
}

/**
 * Default context for a session outside a bound repository: lessons for the
 * organization (no repository), the working-preferences document selected for
 * this profile and organization, and decision capture when this profile and
 * organization opted in and a project inbox is unambiguous.
 */
export function defaultContext(
	store: Store,
	options: AgentContextOptions | undefined,
	target: Omit<ContextTarget, "projectId"> | undefined,
	routedProjectId?: string,
): AgentContextResult {
	if (!target) return { status: "unbound" };
	const same = (row: { workspace: string; org: string; mcpUrl: string }) =>
		row.workspace === target.workspace &&
		row.org === target.org &&
		row.mcpUrl === target.mcpUrl;
	const optIn = (store.decisionCapture ?? []).find(same);
	const reporting = sessionReportingProjects(target, options);
	// One project may have a row per coding tool; count projects, not rows.
	const enabledProjects = [
		...new Set(
			reporting?.filter((row) => row.enabled).map((row) => row.projectId),
		),
	];
	const projects = new Set(
		store.repositories
			.filter(same)
			.map((row) => row.projectId)
			.filter(looksLikeUuid),
	);
	const projectId =
		routedProjectId ??
		(reporting
			? enabledProjects.length === 1
				? enabledProjects[0]
				: undefined
			: optIn?.projectId && looksLikeUuid(optIn.projectId)
				? optIn.projectId
				: projects.size === 1
					? [...projects][0]
					: undefined);
	const sessionId = chatIdentity(options);
	// The same organization-wide selection bound repositories use; an invalid
	// one only drops the document, never the lessons.
	let preference: PreferenceSelection | undefined;
	try {
		preference = organizationDocument(store.preferences, target);
	} catch {
		preference = undefined;
	}
	return {
		status: "bound",
		contextSource: "default",
		workspace: target.workspace,
		org: target.org,
		...(target.organization ? { organization: target.organization } : {}),
		mcpUrl: target.mcpUrl,
		...(projectId ? { projectId } : {}),
		...(optIn &&
		projectId &&
		(!reporting || enabledProjects.includes(projectId))
			? { decisionCapture: true }
			: {}),
		...(preference
			? {
					preferencesWorkspaceId: preference.osWorkspaceId,
					preferencesOutputId: preference.contextOutputId,
				}
			: {}),
		...(sessionId ? { contextSessionId: sessionId } : {}),
	};
}

/** `host/owner` of a normalized origin `host/owner/repo`, or undefined. */
function originOwner(origin: string): string | undefined {
	const normalized = normalizeGitOrigin(origin);
	const cut = normalized.lastIndexOf("/");
	return cut > 0 && normalized.indexOf("/") < cut
		? normalized.slice(0, cut)
		: undefined;
}

/**
 * Organization for an unbound Git repository: the one target that every other
 * bound repository with the same origin owner (`host/owner`) uses. No origin,
 * no sibling, siblings in different organizations, or a sibling whose profile
 * no longer serves it: no target. The saved default never applies inside Git.
 */
export function ownerTarget(
	store: Store,
	repo: Repo,
	options?: AgentContextOptions,
	selectors?: { workspace?: string; organization?: string },
): Omit<ContextTarget, "projectId"> | undefined {
	const owner = repo.origin ? originOwner(repo.origin) : undefined;
	if (!owner) return undefined;
	const siblings = store.repositories.filter(
		(row) =>
			typeof row.origin === "string" &&
			row.origin &&
			originOwner(row.origin) === owner,
	);
	const keys = new Set(
		siblings.map((row) =>
			JSON.stringify([row.workspace, row.org, row.mcpUrl, row.organization]),
		),
	);
	const sibling = siblings[0];
	if (keys.size !== 1 || !sibling || !WORKSPACE.test(sibling.workspace))
		return undefined;
	try {
		const target = contextTarget(
			sibling.workspace,
			sibling.organization,
			options,
		);
		return target.org === sibling.org && target.mcpUrl === sibling.mcpUrl
			? { workspace: sibling.workspace, ...target }
			: undefined;
	} catch {
		return undefined;
	}
}

/** The profile and organization a Tedix call for some context goes to. */
export type OrganizationTarget = Omit<ContextTarget, "projectId">;

/** Default organization outside any bound repository (see `defaultTarget`). */
export function defaultOrganizationTarget(
	options?: AgentContextOptions,
	selectors?: { workspace?: string; organization?: string },
): OrganizationTarget | undefined {
	let store: Store;
	try {
		store = readStore(options);
	} catch {
		return undefined;
	}
	return defaultTarget(store, options, selectors);
}

/** Nearest explicit directory binding; malformed bindings fail closed. */
export function directoryBinding(
	repo: Repo,
	options?: AgentContextOptions,
): Binding | undefined {
	let directory = realpathSync(options?.cwd ?? process.cwd());
	while (directory === repo.root || directory.startsWith(`${repo.root}/`)) {
		const file = join(directory, ".tedix", "context.json");
		if (existsSync(file)) {
			const value = JSON.parse(readFileSync(file, "utf8"));
			if (
				value.version !== 1 ||
				!WORKSPACE.test(value.workspace ?? "") ||
				!looksLikeUuid(value.projectId ?? "")
			)
				throw new Error("Invalid .tedix/context.json binding");
			return {
				...repo,
				...contextTarget(value.workspace, value.organization, options, true),
				workspace: value.workspace,
				projectId: value.projectId,
				selections: [],
				scopeRoutingHint: true,
			};
		}
		if (directory === repo.root) break;
		directory = dirname(directory);
	}
	return undefined;
}

/**
 * The target a recent call routes to, or none. A row whose profile is gone,
 * or a Connect row recorded without its selected organization, names no
 * verified tenant: it is skipped rather than guessed or allowed to fail the
 * whole context.
 */
export function scopeTarget(
	row: SessionScope,
	options?: AgentContextOptions,
): OrganizationTarget | undefined {
	try {
		return {
			workspace: row.workspace,
			...contextTarget(row.workspace, row.organization, options, true),
		};
	} catch {
		return undefined;
	}
}

/**
 * The organization a recent call may claim in `alsoActive`. A shared Connect
 * profile's stored org is the login's own session tenant, never one of its
 * selected organizations, so an organization-less row names only its profile.
 */
export function scopeOrganization(
	row: SessionScope,
	options?: AgentContextOptions,
): string {
	if (row.organization) return row.organization;
	const credentials = readWorkspaceCredentials(row.workspace, options);
	if (!credentials?.mcpUrl || isMultiOrganizationMcpUrl(credentials.mcpUrl))
		return row.workspace;
	return credentials.org ?? row.workspace;
}
