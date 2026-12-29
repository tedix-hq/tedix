import type { WorkAttemptStore } from "./work-attempt-store";
import { decodeJwtPayload } from "./jwt-payload";
import { isMultiOrganizationMcpUrl } from "./oauth-scope-selection";
import { savedDefaultOrganization } from "./agent-context-store";
import {
	DEFAULT_WORKSPACE,
	findConnectSelection,
	getCurrentWorkspace,
	readWorkspaceCredentials,
	type CredentialStoreOpts,
} from "./credential-store";
import {
	isInheritedConnectSignIn,
	isValidSelectedOrganizations,
} from "./oauth-tenant";

/** Resolve selectors before choosing credentials for a command. */
export function resolveCliSelectors(
	input: {
		workspace?: string;
		organization?: string;
	} = {},
	options?: CredentialStoreOpts & {
		env?: NodeJS.ProcessEnv;
		preferredWorkspace?: string;
		fallbackWorkspace?: string;
	},
) {
	const env = options?.env ?? process.env;
	return {
		workspace:
			input.workspace?.trim() ||
			env.TEDIX_WORKSPACE?.trim() ||
			options?.preferredWorkspace ||
			getCurrentWorkspace(options) ||
			(options?.fallbackWorkspace ?? DEFAULT_WORKSPACE),
		organization:
			(input.organization ?? env.TEDIX_ORGANIZATION)?.trim() || undefined,
	};
}

export function cliTargetError(detail: string): Error {
	return new Error(
		`Could not select a Tedix organization for this workspace. ${detail} Use --workspace <profile> to choose a sign-in or --organization <id-or-slug> (TEDIX_ORGANIZATION) to choose an organization in Connect.`,
	);
}

export function selectedCliOrganizations(
	accessToken?: string,
	options?: CredentialStoreOpts,
): string[] {
	const claims = decodeJwtPayload(accessToken ?? "");
	const selected = claims?.tedixSelectedOrganizations;
	if (isValidSelectedOrganizations(selected)) return selected;
	// A skipped consent screen leaves the token without a selection; use the
	// organizations Connect reported for that sign-in when it was saved.
	return isInheritedConnectSignIn(claims)
		? (findConnectSelection(
				claims?.dci as string,
				claims?.sub as string,
				options,
			) ?? [])
		: [];
}

/**
 * The one organization a direct (non-Connect) sign-in belongs to: the tenant
 * signed into the token being sent, else the tenant login verified and saved
 * for this gateway. Never the organization the caller asked for.
 */
function directSignInOrganization(
	input: { url: string; workspace: string; accessToken?: string },
	options?: CredentialStoreOpts,
): string | undefined {
	const tenant = decodeJwtPayload(input.accessToken ?? "")?.dct;
	if (typeof tenant === "string" && tenant) return tenant;
	const saved = readWorkspaceCredentials(input.workspace, options);
	return saved?.mcpUrl === input.url ? saved.org : undefined;
}

/** Apply the selected credential's routing rules after choosing the workspace. */
export function resolveCliTarget(
	input: {
		url: string;
		command: string;
		organization?: string;
		environmentOrganization?: string;
		accessToken?: string;
		workspace: string;
		/** Authentication already verified this external agent's pinned organization. */
		externalAgent?: boolean;
		/** Persistent local bindings need a selected tenant ID, or a server-verified slug. */
		localBinding?: "selected" | "routing-hint";
	},
	options?: CredentialStoreOpts,
): {
	headers: Record<string, string>;
	workspace: string;
	organization?: string;
} {
	const { organization } = resolveCliSelectors(input, {
		env: {
			TEDIX_ORGANIZATION:
				input.environmentOrganization ?? process.env.TEDIX_ORGANIZATION,
		},
	});
	if (input.externalAgent)
		return {
			headers: {},
			workspace: input.workspace,
			...(organization ? { organization } : {}),
		};
	if (!isMultiOrganizationMcpUrl(input.url)) {
		const tenant = directSignInOrganization(input, options);
		if (input.organization?.trim() && organization !== tenant)
			throw cliTargetError(
				`The requested organization does not match the direct tenant profile${tenant ? `, which is signed in to ${tenant}` : ""}.`,
			);
		return {
			headers: {},
			workspace: input.workspace,
			...(tenant ? { organization: tenant } : {}),
		};
	}
	// Raw Code Mode and raw MCP requests keep the organization-qualified
	// surface unless targeted.
	if ((input.command === "code" || input.command === "mcp") && !organization) {
		return { headers: {}, workspace: input.workspace };
	}
	const selected = selectedCliOrganizations(input.accessToken, options);
	let target = organization;
	if (target && input.localBinding && !selected.includes(target)) {
		if (
			!selected.length ||
			input.localBinding !== "routing-hint" ||
			!/^[a-z][a-z0-9-]{0,62}$/.test(target)
		)
			throw cliTargetError(
				"The requested organization must match a selected ID from the saved Connect sign-in.",
			);
	}
	if (!target) {
		if (!selected.length)
			throw cliTargetError("Connect has no valid organization selection.");
		const saved = savedDefaultOrganization(input.workspace, options);
		target =
			(saved && selected.includes(saved) ? saved : undefined) ??
			(selected.length === 1 ? selected[0] : undefined);
		if (!target) {
			throw cliTargetError(
				`Several organizations are selected.\nSelectable organizations:\n${selected.map((id) => `  --organization ${id}`).join("\n")}\nRun tedix orgs -w ${input.workspace} to see organization names.`,
			);
		}
	}
	// This is a routing hint only; the server checks live consent on every call.
	return {
		headers: { "X-Tedix-Organization": target },
		workspace: JSON.stringify([input.workspace, target]),
		organization: target,
	};
}

/** Resolve the organization used by commands that read the saved runner policy. */
export function resolveStoredCliTarget(input: {
	workspace?: string;
	organization?: string;
}) {
	const { workspace, organization } = resolveCliSelectors(input);
	const profile = readWorkspaceCredentials(workspace);
	if (!profile?.mcpUrl) {
		if (organization) return { workspace, organization };
		throw cliTargetError("There is no saved organization for the workspace.");
	}
	const target = resolveCliTarget({
		url: profile.mcpUrl,
		command: "setup",
		workspace,
		organization,
		accessToken: profile.oauthTokens?.access_token,
	});
	if (!target.organization)
		throw cliTargetError("The saved profile has no organization.");
	return { workspace, organization: target.organization };
}

/** Fence only the capability store; profile names still identify auth and handoffs. */
export function organizationScopedAttemptStore(
	store: WorkAttemptStore,
	workspace: string,
): WorkAttemptStore {
	return {
		get: (key) => store.get({ ...key, workspace }),
		set: (key, attemptId, heldUntil) =>
			store.set({ ...key, workspace }, attemptId, heldUntil),
		remove: (key, attemptId) => store.remove({ ...key, workspace }, attemptId),
	};
}
