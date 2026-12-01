import { isHostSessionId } from "@tedix/api-contract/utils/host-session-id";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readSessionScopes, type SessionScope } from "./session-scope";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import {
	credentialDirectory,
	getCurrentWorkspace,
	readWorkspaceCredentials,
	type CredentialStoreOpts,
} from "./credential-store";
import {
	sessionReportingProjects,
	setSessionReporting,
} from "./session-reporting";
import { nearestHostHarness } from "./host-ancestry";
import { withFileLockSync } from "./local-file-lock";
import { looksLikeUuid } from "./shared";
import { decodeJwtPayload } from "./jwt-payload";
import { isMultiOrganizationMcpUrl } from "./oauth-provider";

interface Selection {
	root: string;
	branch: string;
	workItemId: string;
}
interface OutputSelection {
	root: string;
	branch: string;
	osWorkspaceId: string;
	contextOutputId: string;
}
interface ContextTarget {
	/** Exact consent-selected tenant ID for the shared Connect gateway. */
	organization?: string;
	workspace: string;
	org: string;
	mcpUrl: string;
	projectId: string;
}
interface ChatSelection {
	target?: ContextTarget;
	root: string;
	branch: string;
	sessionId: string;
	workItemId?: string;
	osWorkspaceId?: string;
	contextOutputId?: string;
}
interface Binding extends ContextTarget {
	commonDir: string;
	origin: string;
	workspace: string;
	org: string;
	mcpUrl: string;
	projectId: string;
	selections: Selection[];
	outputs?: OutputSelection[];
	chats?: ChatSelection[];
	scopeRoutingHint?: boolean;
}
interface PreferenceSelection {
	workspace: string;
	org: string;
	mcpUrl: string;
	osWorkspaceId: string;
	contextOutputId: string;
}
interface Store {
	version: 1;
	repositories: Binding[];
	preferences?: PreferenceSelection[];
	/** Explicit per-organization opt-in for recording turn ends and replies. */
	decisionCapture?: CaptureOptIn[];
	/**
	 * Organization for sessions outside a bound repository when the profile
	 * serves several. Re-checked against the profile's selection at every use.
	 */
	defaultOrganization?: DefaultOrganization;
}
interface DefaultOrganization {
	workspace: string;
	organization: string;
}
interface CaptureOptIn extends Omit<
	PreferenceSelection,
	"osWorkspaceId" | "contextOutputId"
> {
	/**
	 * Project inbox for sessions outside a bound repository. Unset: the one
	 * project this organization's repository bindings share, if exactly one.
	 */
	projectId?: string;
}
interface Repo {
	root: string;
	commonDir: string;
	origin: string;
	branch: string;
}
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

const WORKSPACE = /^[a-z0-9][a-z0-9-]{0,62}$/;
function storePath(options?: AgentContextOptions): string {
	return join(credentialDirectory(options), "agent-contexts.json");
}
function readStore(options?: AgentContextOptions): Store {
	const path = storePath(options);
	if (!existsSync(path)) return { version: 1, repositories: [] };
	const value = JSON.parse(readFileSync(path, "utf8")) as Store;
	if (value.version !== 1 || !Array.isArray(value.repositories))
		throw new Error(
			"Invalid local agent-context store; inspect setup agents context before enabling reads",
		);
	return value;
}
function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: detachedGitEnv(),
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 2000,
	}).trim();
}
function gitOrigin(cwd: string): string {
	try {
		return git(cwd, ["remote", "get-url", "origin"]);
	} catch {
		/* Missing origin is checked against any binding. */
		return "";
	}
}
/**
 * `remote get-url origin` without a subprocess: the repository config value
 * when no include, URL rewrite, injected or outer-scope remote config can
 * change Git's answer; otherwise the Git command itself.
 */
function remoteOrigin(cwd: string, commonDir: string): string {
	const paths = [join(commonDir, "config")];
	const noSystem = process.env.GIT_CONFIG_NOSYSTEM;
	if (!noSystem || /^(?:0|false|no|off)$/i.test(noSystem))
		paths.push(process.env.GIT_CONFIG_SYSTEM ?? "/etc/gitconfig");
	const home = process.env.HOME;
	if (process.env.GIT_CONFIG_GLOBAL) paths.push(process.env.GIT_CONFIG_GLOBAL);
	else if (home) paths.push(join(home, ".gitconfig"));
	if (process.env.XDG_CONFIG_HOME)
		paths.push(join(process.env.XDG_CONFIG_HOME, "git", "config"));
	else if (home) paths.push(join(home, ".config", "git", "config"));
	const texts = paths.map((path) => {
		try {
			return readFileSync(path, "utf8");
		} catch {
			return "";
		}
	});
	if (
		process.env.GIT_CONFIG_COUNT ||
		process.env.GIT_CONFIG_PARAMETERS ||
		process.env.GIT_CONFIG ||
		texts.some(
			(text, index) =>
				/include|insteadof/i.test(text) ||
				(index === 0 && /worktreeconfig/i.test(text)) ||
				(index > 0 && /^\s*\[\s*remote(?:\.|\s|")/im.test(text)),
		)
	)
		return gitOrigin(cwd);
	let found = false;
	const urls: string[] = [];
	for (const match of texts[0]!.matchAll(/^\s*\[([^\]]+)\]([^[]*)/gm)) {
		const header = (match[1] ?? "").trim();
		const modern = /^[rR][eE][mM][oO][tT][eE]\s+"([^"]+)"$/.exec(header);
		const isOrigin = modern
			? modern[1] === "origin"
			: /^remote\.origin$/i.test(header);
		if (!isOrigin) continue;
		found = true;
		for (const url of (match[2] ?? "").matchAll(/^\s*url\s*=(.*)$/gim))
			urls.push((url[1] ?? "").trim());
	}
	if (!found) return "";
	if (!urls.length || urls.some((value) => !value || /["\\#;]/.test(value)))
		return gitOrigin(cwd);
	return urls.at(-1)!;
}
/**
 * Git decides repository membership, but outside any repository `rev-parse`
 * always exits 128: every resolve in a plain folder paid a fork+exec just to
 * fail. `detachedGitEnv` strips the variables that could point elsewhere, so
 * when no ancestor directory holds a `.git` entry the miss is certain and the
 * spawn is skipped. Any marker at all — worktree gitfile, submodule, bare
 * candidate — still runs the real check.
 */
function repoAt(options?: AgentContextOptions): Repo {
	const cwd = resolve(options?.cwd ?? process.cwd());
	let inside = cwd;
	try {
		inside = realpathSync(cwd);
	} catch {
		/* The spawn below reports the unreadable directory. */
	}
	for (let directory = inside; ; directory = dirname(directory)) {
		if (existsSync(join(directory, ".git"))) break;
		if (dirname(directory) === directory)
			throw new Error("Not inside a Git repository");
	}
	const [rootValue, commonDirValue, gitDirValue] = git(cwd, [
		"rev-parse",
		"--show-toplevel",
		"--git-common-dir",
		"--git-dir",
	]).split("\n");
	if (!rootValue || !commonDirValue || !gitDirValue)
		throw new Error("Git returned incomplete repository metadata");
	const root = realpathSync(rootValue);
	const head = readFileSync(resolve(cwd, gitDirValue, "HEAD"), "utf8").trim();
	const branch = head.startsWith("ref: refs/heads/")
		? head.slice("ref: refs/heads/".length)
		: "";
	return {
		root,
		commonDir: realpathSync(resolve(cwd, commonDirValue)),
		origin: remoteOrigin(cwd, resolve(cwd, commonDirValue)),
		branch,
	};
}
function checkedBinding(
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
function contextTarget(
	workspace: string,
	organization: string | undefined,
	options?: AgentContextOptions,
	routingHint = false,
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
	if (isMultiOrganizationMcpUrl(profile.mcpUrl)) {
		const selected = decodeJwtPayload(
			profile.oauthTokens?.access_token ?? "",
		)?.tedixSelectedOrganizations;
		if (
			!organization ||
			!Array.isArray(selected) ||
			selected.length < 1 ||
			selected.length > 10 ||
			selected.some((id) => typeof id !== "string" || !id || id.length > 256) ||
			new Set(selected).size !== selected.length ||
			(!selected.includes(organization) &&
				!(routingHint && /^[a-z][a-z0-9-]{0,62}$/.test(organization)))
		)
			throw new Error(
				"Connect context requires --organization <selected ID> from tedix auth status; renew login if the organization is unavailable",
			);
		return { org: organization, organization, mcpUrl: profile.mcpUrl };
	}
	if (organization)
		throw new Error(
			"--organization requires a Connect profile; choose the tenant profile with --workspace",
		);
	if (!profile.org)
		throw new Error(
			"Choose a saved organization profile; run tedix auth status first",
		);
	return { org: profile.org, mcpUrl: profile.mcpUrl };
}

function selectedWork(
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

function chatIdentity(options?: AgentContextOptions): string | undefined {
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
function chatBinding(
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
function organizationDocument(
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

function pinnedDefault(store: Store): DefaultOrganization | undefined {
	const pinned = store.defaultOrganization;
	return pinned &&
		typeof pinned === "object" &&
		typeof pinned.workspace === "string" &&
		WORKSPACE.test(pinned.workspace) &&
		typeof pinned.organization === "string" &&
		pinned.organization.length > 0 &&
		pinned.organization.length <= 256
		? pinned
		: undefined;
}

/** Read the existing saved choice; callers must check current consent. */
export function savedDefaultOrganization(
	workspace: string,
	options?: CredentialStoreOpts,
): string | undefined {
	const pinned = pinnedDefault(readStore(options));
	return pinned?.workspace === workspace ? pinned.organization : undefined;
}

/**
 * The profile and organization a session outside any bound repository works
 * in: TEDIX_WORKSPACE, else the saved default's profile, else the current
 * profile; and TEDIX_ORGANIZATION, else the saved default organization (for
 * that profile), else the profile's only organization. Several selectable
 * organizations and none chosen, or a choice the profile no longer serves, is
 * no target: never a guess.
 */
function defaultTarget(
	store: Store,
	options?: AgentContextOptions,
): Omit<ContextTarget, "projectId"> | undefined {
	const env = options?.env ?? process.env;
	const pinned = pinnedDefault(store);
	const workspace =
		env.TEDIX_WORKSPACE?.trim() ||
		pinned?.workspace ||
		getCurrentWorkspace(options) ||
		"";
	if (!WORKSPACE.test(workspace)) return undefined;
	const profile = readWorkspaceCredentials(workspace, options);
	if (!profile?.mcpUrl) return undefined;
	const requested =
		env.TEDIX_ORGANIZATION?.trim() ||
		(pinned?.workspace === workspace ? pinned.organization : undefined);
	let organization: string | undefined;
	if (isMultiOrganizationMcpUrl(profile.mcpUrl)) {
		const selected = decodeJwtPayload(
			profile.oauthTokens?.access_token ?? "",
		)?.tedixSelectedOrganizations;
		if (!Array.isArray(selected)) return undefined;
		organization =
			requested ?? (selected.length === 1 ? String(selected[0]) : undefined);
		if (!organization) return undefined;
	} else if (requested && requested !== profile.org) return undefined;
	try {
		return { workspace, ...contextTarget(workspace, organization, options) };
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
function defaultContext(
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
function ownerTarget(
	store: Store,
	repo: Repo,
	options?: AgentContextOptions,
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

/** `git@host:a/b.git`, `https://host/a/b/` → `host/a/b` (lowercase). */
export function normalizeGitOrigin(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/^[a-z+]+:\/\//, "")
		.replace(/^[^@/]+@([^:/]+):/, "$1/")
		.replace(/^[^@/]+@/, "")
		.replace(/\.git$/, "")
		.replace(/\/+$/, "");
}

/** Default organization outside any bound repository (see `defaultTarget`). */
export function defaultOrganizationTarget(
	options?: AgentContextOptions,
): OrganizationTarget | undefined {
	let store: Store;
	try {
		store = readStore(options);
	} catch {
		return undefined;
	}
	return defaultTarget(store, options);
}

/**
 * The organization each bound repository works in, keyed by normalized Git
 * origin. A binding whose profile no longer serves it is left out, and an
 * origin bound to two different targets is left out: never a guess.
 */
export function repositoryTargetsByOrigin(
	options?: AgentContextOptions,
): Map<string, OrganizationTarget> {
	const targets = new Map<string, OrganizationTarget>();
	const ambiguous = new Set<string>();
	let store: Store;
	try {
		store = readStore(options);
	} catch {
		return targets;
	}
	for (const binding of store.repositories) {
		if (!binding.origin || !WORKSPACE.test(binding.workspace)) continue;
		let target: OrganizationTarget;
		try {
			const resolved = contextTarget(
				binding.workspace,
				binding.organization,
				options,
			);
			if (resolved.org !== binding.org || resolved.mcpUrl !== binding.mcpUrl)
				continue;
			target = { workspace: binding.workspace, ...resolved };
		} catch {
			continue;
		}
		const origin = normalizeGitOrigin(binding.origin);
		const existing = targets.get(origin);
		if (
			existing &&
			(existing.workspace !== target.workspace || existing.org !== target.org)
		)
			ambiguous.add(origin);
		targets.set(origin, target);
	}
	for (const origin of ambiguous) targets.delete(origin);
	return targets;
}

/** Nearest explicit directory binding; malformed bindings fail closed. */
function directoryBinding(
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
function scopeTarget(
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
function scopeOrganization(
	row: SessionScope,
	options?: AgentContextOptions,
): string {
	if (row.organization) return row.organization;
	const credentials = readWorkspaceCredentials(row.workspace, options);
	if (!credentials?.mcpUrl || isMultiOrganizationMcpUrl(credentials.mcpUrl))
		return row.workspace;
	return credentials.org ?? row.workspace;
}

/** Local correlation only. Does not read the gateway or restore an Attempt credential. */
export function resolveAgentContext(
	options?: AgentContextOptions,
): AgentContextResult {
	return resolveAgentContextWithRepo(options);
}

function resolveAgentContextWithRepo(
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

export function changeAgentContext(
	action:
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
	input: {
		workspace?: string;
		organization?: string;
		projectId?: string;
		workItemId?: string;
		osWorkspaceId?: string;
		contextOutputId?: string;
		/** disable-decision-capture: confirm stopping other bound repositories too. */
		organizationWide?: boolean;
	},
	options?: AgentContextOptions,
): AgentContextResult {
	let repo: Repo | undefined;
	let repositoryError: unknown;
	try {
		repo = repoAt(options);
	} catch (error) {
		repositoryError = error;
	}
	if (
		action === "enable-decision-capture" ||
		action === "disable-decision-capture"
	) {
		if (!repo || !insideBoundRepository(repo, options))
			return changeDefaultCapture(
				action === "enable-decision-capture",
				input.projectId,
				input.organizationWide === true,
				options,
			);
	} else if (!repo) throw repositoryError;
	const sessionId = chatIdentity(options);
	const directory = credentialDirectory(options);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	withFileLockSync(join(directory, "locks", "agent-contexts"), () => {
		const store = readStore(options);
		let binding = store.repositories.find(
			(row) => row.commonDir === repo.commonDir,
		);
		if (action === "bind") {
			if (
				!input.workspace ||
				!WORKSPACE.test(input.workspace) ||
				!input.projectId ||
				!looksLikeUuid(input.projectId)
			)
				throw new Error(
					"bind requires --workspace <profile> and --project <UUID>",
				);
			const selectedTarget = contextTarget(
				input.workspace,
				input.organization,
				options,
			);
			if (!repo.origin)
				throw new Error("Bind a repository with an explicit origin remote");
			if (
				binding &&
				(binding.workspace !== input.workspace ||
					binding.org !== selectedTarget.org ||
					binding.projectId !== input.projectId ||
					binding.mcpUrl !== selectedTarget.mcpUrl ||
					binding.origin !== repo.origin)
			)
				throw new Error(
					"A different binding exists; unbind it explicitly before choosing another target",
				);
			binding ??= {
				commonDir: repo.commonDir,
				origin: repo.origin,
				workspace: input.workspace,
				...selectedTarget,
				projectId: input.projectId,
				selections: [],
			};
			if (!store.repositories.includes(binding))
				store.repositories.push(binding);
		} else if (action === "connect") {
			if (!binding)
				throw new Error("This repository is not bound; use context bind first");
			if (!sessionId || !repo.branch)
				throw new Error(
					"connect requires a chat identity (Codex chat or Claude Code session) and named branch",
				);
			if (binding.origin !== repo.origin)
				throw new Error(
					"Repository origin changed; bind the intended repository explicitly",
				);
			if (
				!input.workspace ||
				!WORKSPACE.test(input.workspace) ||
				!input.projectId ||
				!looksLikeUuid(input.projectId)
			)
				throw new Error(
					"connect requires --workspace <profile> and --project <UUID>",
				);
			const selectedTarget = contextTarget(
				input.workspace,
				input.organization,
				options,
			);
			const rows = (binding.chats ?? []).filter(
				(row) =>
					row.root === repo.root && row.sessionId.toLowerCase() === sessionId,
			);
			if (rows.length > 1)
				throw new Error(
					"Duplicate chat context; inspect the local context store",
				);
			const row = rows[0];
			if (row && row.branch !== repo.branch)
				throw new Error(
					"Chat branch changed; clear and disconnect-output before connecting",
				);
			const target = {
				workspace: input.workspace,
				...selectedTarget,
				projectId: input.projectId,
			};
			const old = row?.target ?? binding;
			const changed =
				old.workspace !== target.workspace ||
				old.org !== target.org ||
				old.mcpUrl !== target.mcpUrl ||
				old.projectId !== target.projectId;
			if (changed && (row?.workItemId || row?.contextOutputId))
				throw new Error(
					"Clear Work and disconnect-output before changing the chat target",
				);
			binding.chats = (binding.chats ?? []).filter(
				(r) => r.root !== repo.root || r.sessionId.toLowerCase() !== sessionId,
			);
			binding.chats.push({
				...row,
				root: repo.root,
				branch: repo.branch,
				sessionId,
				target,
			});
		} else if (action === "unbind") {
			store.repositories = store.repositories.filter(
				(row) => row.commonDir !== repo.commonDir,
			);
		} else if (
			action === "enable-decision-capture" ||
			action === "disable-decision-capture"
		) {
			if (!binding)
				throw new Error("This repository is not bound; use context bind first");
			const active = chatBinding(binding, repo, options).binding;
			checkedBinding(active, repo, options);
			const same = (row: CaptureOptIn) =>
				row.workspace === active.workspace &&
				row.org === active.org &&
				row.mcpUrl === active.mcpUrl;
			if (action === "disable-decision-capture" && !input.organizationWide)
				refuseWideCaptureStop(store, active, repo.commonDir);
			const pinned = (store.decisionCapture ?? []).find(same)?.projectId;
			store.decisionCapture = (store.decisionCapture ?? []).filter(
				(row) => !same(row),
			);
			if (action === "enable-decision-capture")
				store.decisionCapture.push({
					workspace: active.workspace,
					org: active.org,
					mcpUrl: active.mcpUrl,
					...(pinned ? { projectId: pinned } : {}),
				});
		} else if (
			action === "connect-preferences" ||
			action === "disconnect-preferences"
		) {
			if (!binding)
				throw new Error("This repository is not bound; use context bind first");
			const active = chatBinding(binding, repo, options).binding;
			checkedBinding(active, repo, options);
			const connect = action.startsWith("connect-");
			if (
				connect &&
				(!input.osWorkspaceId ||
					!looksLikeUuid(input.osWorkspaceId) ||
					!input.contextOutputId ||
					!looksLikeUuid(input.contextOutputId))
			)
				throw new Error(
					"connect-preferences requires --os-workspace <UUID> and --output <UUID>",
				);
			const rows = (store.preferences ?? []).filter(
				(row) =>
					row.workspace !== active.workspace ||
					row.org !== active.org ||
					row.mcpUrl !== active.mcpUrl,
			);
			store.preferences = rows;
			if (connect)
				rows.push({
					workspace: active.workspace,
					org: active.org,
					mcpUrl: active.mcpUrl,
					osWorkspaceId: input.osWorkspaceId!,
					contextOutputId: input.contextOutputId!,
				});
		} else {
			if (!binding)
				throw new Error("This repository is not bound; use context bind first");
			const original = binding;
			let chat: ChatSelection | undefined;
			let chatTarget: ContextTarget | undefined;
			if (sessionId) {
				if (!repo.branch)
					throw new Error("Select chat context on a named branch");
				chat = original.chats?.find(
					(row) =>
						row.root === repo.root && row.sessionId.toLowerCase() === sessionId,
				);
				if (
					chat &&
					chat.branch !== repo.branch &&
					action !== "clear" &&
					action !== "disconnect-output"
				)
					throw new Error(
						"Chat branch changed; clear and disconnect-output before selecting a new context",
					);
				chatTarget = chat?.target;
				if (chat && chat.branch !== repo.branch) chat = undefined;
				binding = {
					...original,
					...chatTarget,
					organization: chatTarget
						? chatTarget.organization
						: original.organization,
					selections: chat?.workItemId
						? [
								{
									root: repo.root,
									branch: repo.branch,
									workItemId: chat.workItemId,
								},
							]
						: [],
					outputs: chat?.contextOutputId
						? [
								{
									root: repo.root,
									branch: repo.branch,
									osWorkspaceId: chat.osWorkspaceId!,
									contextOutputId: chat.contextOutputId,
								},
							]
						: [],
				};
			} else if (original.chats?.some((row) => row.root === repo.root)) {
				throw new Error(
					"Chat-scoped context requires --session or the current chat identity (Codex chat or Claude Code session)",
				);
			}
			checkedBinding(binding, repo, options);
			if (action === "connect-output" || action === "disconnect-output") {
				if (
					action === "connect-output" &&
					(!repo.branch ||
						!input.osWorkspaceId ||
						!looksLikeUuid(input.osWorkspaceId) ||
						!input.contextOutputId ||
						!looksLikeUuid(input.contextOutputId))
				)
					throw new Error(
						"connect-output requires a named branch, --os-workspace <UUID> and --output <UUID>",
					);
				binding.outputs = (binding.outputs ?? []).filter(
					(row) => row.root !== repo.root,
				);
				if (action === "connect-output")
					binding.outputs.push({
						root: repo.root,
						branch: repo.branch,
						osWorkspaceId: input.osWorkspaceId!,
						contextOutputId: input.contextOutputId!,
					});
			} else {
				if (
					action === "select" &&
					(!input.workItemId || !looksLikeUuid(input.workItemId))
				)
					throw new Error("select requires a full Work Item UUID");
				binding.selections = binding.selections.filter(
					(row) => row.root !== repo.root,
				);
				if (action === "select") {
					if (!repo.branch)
						throw new Error(
							"Select Work on a named branch, or supply an explicit Work ID to the session",
						);
					binding.selections.push({
						root: repo.root,
						branch: repo.branch,
						workItemId: input.workItemId!,
					});
					selectedWork(binding, repo);
				}
			}
			if (sessionId) {
				const work = binding.selections.find((row) => row.root === repo.root);
				const output = binding.outputs?.find((row) => row.root === repo.root);
				original.chats = (original.chats ?? []).filter(
					(row) =>
						row.root !== repo.root || row.sessionId.toLowerCase() !== sessionId,
				);
				original.chats.push({
					root: repo.root,
					branch: repo.branch,
					sessionId,
					...(chatTarget ? { target: chatTarget } : {}),
					...(work ? { workItemId: work.workItemId } : {}),
					...(output
						? {
								osWorkspaceId: output.osWorkspaceId,
								contextOutputId: output.contextOutputId,
							}
						: {}),
				});
			}
		}
		writeStore(store, options);
	});
	return resolveAgentContextWithRepo(options, repo);
}

function writeStore(store: Store, options?: AgentContextOptions): void {
	const path = storePath(options);
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, {
			mode: 0o600,
			flag: "wx",
		});
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

function insideBoundRepository(
	repo: Repo,
	options?: AgentContextOptions,
): boolean {
	try {
		return readStore(options).repositories.some(
			(row) => row.commonDir === repo.commonDir,
		);
	} catch {
		return false;
	}
}

/**
 * Decision-capture opt-in outside a bound repository: for the default
 * organization only (see `defaultTarget`), optionally pinning the project
 * inbox its questions go to.
 */
function changeDefaultCapture(
	enable: boolean,
	projectId: string | undefined,
	organizationWide: boolean,
	options?: AgentContextOptions,
): AgentContextResult {
	const target = defaultTarget(readStore(options), options);
	if (!target)
		throw new Error(
			"No single organization for this folder: run setup agents context set-default-organization <selected ID>, set TEDIX_ORGANIZATION to a selected organization ID (see tedix auth status), or run in a bound repository",
		);
	if (projectId !== undefined && (!enable || !looksLikeUuid(projectId)))
		throw new Error("--project takes a project UUID and only when enabling");
	const directory = credentialDirectory(options);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	withFileLockSync(join(directory, "locks", "agent-contexts"), () => {
		const store = readStore(options);
		if (!enable && !organizationWide) refuseWideCaptureStop(store, target);
		const rows = store.decisionCapture ?? [];
		const old = rows.find(
			(row) =>
				row.workspace === target.workspace &&
				row.org === target.org &&
				row.mcpUrl === target.mcpUrl,
		);
		store.decisionCapture = rows.filter((row) => row !== old);
		if (enable) {
			const project = projectId ?? old?.projectId;
			store.decisionCapture.push({
				workspace: target.workspace,
				org: target.org,
				mcpUrl: target.mcpUrl,
				...(project ? { projectId: project } : {}),
			});
		}
		writeStore(store, options);
	});
	return resolveAgentContext({ ...options, allowDefault: true });
}

/**
 * The opt-in is per organization, so disabling it from one repository (or
 * from outside any) also stops every other bound repository of that
 * organization. A scratch-repository cleanup once did exactly that, silently;
 * that now needs --organization-wide. Unbinding never touches the opt-in.
 */
function refuseWideCaptureStop(
	store: Store,
	target: { workspace: string; org: string; mcpUrl: string },
	exceptCommonDir?: string,
): void {
	const others = store.repositories.filter(
		(row) =>
			row.commonDir !== exceptCommonDir &&
			row.workspace === target.workspace &&
			row.org === target.org &&
			row.mcpUrl === target.mcpUrl,
	).length;
	if (others)
		throw new Error(
			`disable-decision-capture would stop decision capture for organization ${target.org} everywhere, including ${others} other bound ${others === 1 ? "repository" : "repositories"}. To stop only this repository, run unbind (it keeps the organization's opt-in). To stop it everywhere, add --organization-wide.`,
		);
}

/**
 * Save (or clear) the organization sessions outside a bound repository use
 * when the profile serves several. The value must be one the profile has
 * selected now; it is re-checked at every use and ignored once unselected.
 */
export function setDefaultOrganization(
	value: string | undefined,
	workspaceInput: string | undefined,
	options?: AgentContextOptions,
): AgentContextResult {
	const directory = credentialDirectory(options);
	let pinned: DefaultOrganization | undefined;
	if (value !== undefined) {
		const env = options?.env ?? process.env;
		const workspace =
			workspaceInput ||
			env.TEDIX_WORKSPACE?.trim() ||
			getCurrentWorkspace(options) ||
			"";
		if (!WORKSPACE.test(workspace))
			throw new Error("Choose a saved profile with --workspace <profile>");
		const profile = readWorkspaceCredentials(workspace, options);
		if (!profile?.mcpUrl)
			throw new Error("Choose a saved profile; run tedix auth status first");
		const multi = isMultiOrganizationMcpUrl(profile.mcpUrl);
		const selected: unknown = multi
			? decodeJwtPayload(profile.oauthTokens?.access_token ?? "")
					?.tedixSelectedOrganizations
			: [profile.org];
		const candidates = Array.isArray(selected)
			? selected.filter((id): id is string => typeof id === "string")
			: [];
		// An exact ID, or a slug naming the organization ID org_<slug>.
		const organization = [value, `org_${value}`].find((id) =>
			candidates.includes(id),
		);
		if (!organization)
			throw new Error(
				`${value} is not an organization this profile selected; see tedix auth status, or renew login to select it`,
			);
		contextTarget(workspace, multi ? organization : undefined, options);
		pinned = { workspace, organization };
	}
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	withFileLockSync(join(directory, "locks", "agent-contexts"), () => {
		const store = readStore(options);
		if (pinned) store.defaultOrganization = pinned;
		else delete store.defaultOrganization;
		writeStore(store, options);
	});
	const store = readStore(options);
	return defaultContext(store, options, defaultTarget(store, options));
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
