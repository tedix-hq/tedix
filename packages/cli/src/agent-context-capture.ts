import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	resolveAgentContext,
	type AgentContextOptions,
	type AgentContextResult,
} from "./agent-context";
import type { Repo } from "./agent-context-git";
import {
	readStore,
	WORKSPACE,
	writeStore,
	type AgentContextStore as Store,
	type DefaultOrganization,
} from "./agent-context-store";
import {
	contextTarget,
	defaultContext,
	defaultTarget,
} from "./agent-context-targets";
import {
	credentialDirectory,
	readWorkspaceCredentials,
} from "./credential-store";
import { withFileLockSync } from "./local-file-lock";
import { isMultiOrganizationMcpUrl } from "./oauth-scope-selection";
import {
	cliTargetError,
	resolveCliSelectors,
	selectedCliOrganizations,
} from "./organization-target";
import { looksLikeUuid } from "./shared";

export function insideBoundRepository(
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
export function changeDefaultCapture(
	enable: boolean,
	projectId: string | undefined,
	organizationWide: boolean,
	options?: AgentContextOptions,
): AgentContextResult {
	const target = defaultTarget(readStore(options), options);
	if (!target)
		throw cliTargetError("No single organization is selected for this folder.");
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
export function refuseWideCaptureStop(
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
		const { workspace } = resolveCliSelectors(
			{ workspace: workspaceInput },
			{
				...options,
				fallbackWorkspace: "",
			},
		);
		if (!WORKSPACE.test(workspace))
			throw new Error("Choose a saved profile with --workspace <profile>");
		const profile = readWorkspaceCredentials(workspace, options);
		if (!profile?.mcpUrl)
			throw new Error("Choose a saved profile; run tedix auth status first");
		const multi = isMultiOrganizationMcpUrl(profile.mcpUrl);
		const candidates = multi
			? selectedCliOrganizations(profile.oauthTokens?.access_token)
			: [profile.org];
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
