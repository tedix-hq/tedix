import { decodeJwtPayload } from "./jwt-payload";
import { type AvailableWorkspace, listAvailableWorkspaces } from "./account";
import {
	printAuthStatus,
	renewStoredLogin,
	resolveStoredLoginAuth,
} from "./auth-resolve";
import {
	clearAllCredentials,
	listWorkspaces,
	readWorkspaceCredentials,
	setCurrentWorkspace,
} from "./credential-store";
import { logoutMessage, logoutWorkspace } from "./oauth-revoke";
import { errorText } from "./format-trace-inspect";
import { TedixHomeClient } from "./home-client";
import { isMultiOrganizationMcpUrl } from "./oauth-scope-selection";
import {
	handOffRenewal,
	RENEWAL_HANDOFF_ENV,
	RENEWAL_REJECTED_TOKEN_ENV,
} from "./stored-session-renewal";
import { type CliOptions } from "./shared";
import {
	resolveCliTarget,
	resolveCliSelectors,
	selectedCliOrganizations,
} from "./organization-target";

export async function runAuthCommand(options: CliOptions) {
	// Internal: the detached renewer started by renewStoredSession.
	if (options.prompt?.trim() === "renew") {
		if (process.env[RENEWAL_HANDOFF_ENV]) {
			handOffRenewal(resolveCliSelectors(options).workspace);
			return;
		}
		process.stdout.write(
			`${await renewStoredLogin(resolveCliSelectors(options).workspace, process.env[RENEWAL_REJECTED_TOKEN_ENV])}\n`,
		);
		return;
	}
	const [authCommand, ...authArgs] = (options.prompt ?? "").trim().split(/\s+/);
	if (authCommand === "app-sign-in") {
		const { appSignIn } = await import("./app-sign-in");
		process.stdout.write(
			`${await appSignIn(resolveCliSelectors(options).workspace, authArgs)}\n`,
		);
		return;
	}
	if ((options.prompt ?? "status").trim() !== "status") {
		throw new Error(
			`Unknown auth command "${options.prompt}". Usage: tedix auth status`,
		);
	}
	if (!printAuthStatus(options)) process.exitCode = 1;
}

export function listWorkspaceProfiles(options: CliOptions) {
	const list = listWorkspaces();
	if (options.json) {
		console.log(JSON.stringify(list, null, 2));
		return;
	}
	if (list.length === 0) {
		console.log(
			"No workspaces yet. Run `tedix login --workspace <name> --url <gateway-mcp-url>`.",
		);
		return;
	}
	for (const w of list) {
		const mark = w.current ? "*" : " ";
		const exp = w.accessTokenExpiresAtSeconds
			? new Date(w.accessTokenExpiresAtSeconds * 1000).toISOString()
			: "";
		console.log(
			`${mark} ${w.name}\t${w.mcpUrl ?? ""}\t${w.loginId || "(unknown)"}${exp ? `\t${exp}` : ""}`,
		);
	}
}

export function useWorkspaceProfile(options: CliOptions) {
	const name = options.prompt?.trim();
	if (!name) throw new Error("Usage: tedix use <workspace>");
	try {
		setCurrentWorkspace(name);
	} catch {
		const names = listWorkspaces().map((w) => w.name);
		throw new Error(
			`No stored workspace "${name}". Available: ${names.length ? names.join(", ") : "(none)"}. Log in with \`tedix login --workspace ${name} --url <gateway-mcp-url>\`.`,
		);
	}
	console.log(`Now using workspace "${name}".`);
}

export async function listAccountOrganizations(options: CliOptions) {
	// Any tenant gateway login can enumerate this user's own D1 memberships;
	// first-run users never need a platform-wide operator grant.
	const { workspace: ws } = resolveCliSelectors(options, {
		fallbackWorkspace: "",
	});
	if (!ws) {
		throw new Error(
			"A stored organization login is required. Run `tedix login` first.",
		);
	}
	const { auth } = await resolveStoredLoginAuth(ws);
	if (!auth) {
		throw new Error(
			`No stored login for workspace "${ws}". Run \`tedix login\` first.`,
		);
	}
	let available: AvailableWorkspace[];
	const stored = readWorkspaceCredentials(ws);
	const accountClient = new TedixHomeClient({
		headers: {
			...auth.headers,
			...resolveCliTarget({
				url: stored?.mcpUrl ?? options.url,
				command: "code",
				organization: options.organization,
				workspace: ws,
				accessToken:
					(await auth.oauthProvider?.tokens())?.access_token ??
					auth.headers.Authorization?.replace(/^Bearer\s+/i, ""),
			}).headers,
		},
		oauthProvider: auth.oauthProvider,
		url: stored?.mcpUrl ?? options.url,
	});
	try {
		available = await listAvailableWorkspaces({ client: accountClient });
	} catch (error) {
		throw new Error(`Could not list your orgs: ${errorText(error)}`);
	} finally {
		await accountClient.close();
	}
	const orgsToken =
		(await auth.oauthProvider?.tokens())?.access_token ??
		auth.headers.Authorization?.replace(/^Bearer\s+/i, "") ??
		"";
	const claims = decodeJwtPayload(orgsToken);
	const selected = selectedCliOrganizations(orgsToken);
	const approved = (o: AvailableWorkspace) =>
		(!isMultiOrganizationMcpUrl(stored?.mcpUrl ?? options.url) &&
			claims?.dct === o.descopeTenantId) ||
		selected.includes(o.org) ||
		(o.descopeTenantId !== null && selected.includes(o.descopeTenantId));
	const loggedInAs = (o: AvailableWorkspace): string | null =>
		approved(o) ? ws : null;
	if (options.json) {
		console.log(
			JSON.stringify(
				available.map((o) => ({
					...o,
					approved: approved(o),
					loggedInAs: loggedInAs(o),
				})),
				null,
				2,
			),
		);
		return;
	}
	if (available.length === 0) {
		console.log("You are not a member of any organizations.");
		return;
	}
	console.log("Organizations you belong to:");
	for (const o of available) {
		const have = loggedInAs(o);
		if (have) {
			console.log(`  ✓ ${o.slug}\t${o.name} (approved in "${have}")`);
		} else if (o.gatewayUrl) {
			console.log(
				`    ${o.slug}\t${o.name} (not approved; run tedix login to review access)`,
			);
		} else {
			console.log(`    ${o.slug}\t${o.name} (no MCP gateway provisioned)`);
		}
	}
}

export async function runLogoutCommand(options: CliOptions) {
	if (options.all) {
		for (const { name } of listWorkspaces()) {
			const outcome = await logoutWorkspace(name);
			(outcome === "failed" || outcome === "unsupported"
				? console.error
				: console.log)(logoutMessage(name, outcome));
		}
		clearAllCredentials();
		console.log("Logged out of all workspaces — credentials cleared.");
		return;
	}
	const { workspace } = resolveCliSelectors(options, {
		fallbackWorkspace: "",
	});
	if (!workspace) {
		console.log("No stored login to clear.");
		return;
	}
	const outcome = await logoutWorkspace(workspace);
	(outcome === "failed" || outcome === "unsupported"
		? console.error
		: console.log)(logoutMessage(workspace, outcome));
}
