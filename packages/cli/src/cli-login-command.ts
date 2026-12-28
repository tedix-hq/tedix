import { computer } from "./computer";
import { decodeJwtPayload } from "./jwt-payload";
import { readConnectSelection } from "./account";
import { isInheritedConnectSignIn } from "./oauth-tenant";
import { selectWorkspaceInBrowser } from "./browser-workspace-selection";
import {
	requireExplicitTedixLoginTenant,
	resolveLoginWorkspaceName,
	workspaceNameFromGateway,
	workspaceNameFromOrg,
} from "./auth-resolve";
import {
	DEFAULT_WORKSPACE,
	readWorkspaceCredentials,
	setCurrentWorkspace,
	type WorkspaceCredential,
	writeWorkspaceCredentials,
} from "./credential-store";
import { errorText } from "./format-trace-inspect";
import { DEFAULT_TEDIX_MCP_URL, LOCAL_TEDIX_MCP_URL } from "./gateway-urls";
import { TedixHomeClient } from "./home-client";
import {
	beginSdkOAuthLogin,
	openBrowser,
	TEDIX_OAUTH_CLIENT_ID,
	WorkspaceOAuthProvider,
} from "./oauth-provider";
import {
	requireHumanLogin,
	issuedOAuthScopes,
	TEDIX_CONNECT_MCP_URL,
	isMultiOrganizationMcpUrl,
	isTedixHostedMcpUrl,
} from "./oauth-scope-selection";
import { type CliOptions } from "./shared";
import { selectedCliOrganizations } from "./organization-target";
import { resolvePublicCliWorkspace } from "./workspace-resolver";

/** Read the exact `--org <tenant>` supplied to `tedix login`. */
function readOrgFlag(argv: string[]): string | undefined {
	const i = argv.indexOf("--org");
	const v = i >= 0 ? argv[i + 1] : undefined;
	return v && !v.startsWith("-") ? v : undefined;
}

export async function runLoginCommand(options: CliOptions) {
	requireHumanLogin();
	const reconnect =
		process.env.TEDIX_DESKTOP_APP === "1" &&
		process.env.TEDIX_DESKTOP_RECONNECT === "1";
	const previous =
		reconnect && options.workspace
			? readWorkspaceCredentials(options.workspace)
			: null;
	if (reconnect) {
		if (!previous?.mcpUrl)
			throw new Error(`This ${computer} no longer has that saved sign-in.`);
		options.url = previous.mcpUrl;
		options.urlExplicit = true;
	}
	const tenant =
		reconnect && isMultiOrganizationMcpUrl(options.url)
			? undefined
			: (previous?.org ?? readOrgFlag(process.argv));
	// Ordinary first-run login goes directly to the organization's own OAuth
	// resource. No platform-wide operator grant is required first.
	let orgSlugArg = options.prompt?.trim();
	const multiOrganizationLogin =
		(reconnect || process.env.TEDIX_DESKTOP_APP !== "1") &&
		!tenant &&
		!orgSlugArg &&
		(!options.urlExplicit || isMultiOrganizationMcpUrl(options.url));
	if (multiOrganizationLogin) {
		if (!reconnect) options.url = TEDIX_CONNECT_MCP_URL;
		options.urlExplicit = true;
		console.error(
			"Opening Tedix Connect to choose permissions and organizations…",
		);
	}
	let selectedOrganizations: Array<{ organization: string; tenant: string }> =
		[];
	let selectedScopes: string[] | undefined;
	let continueLoginInBrowser: ((authorizationUrl: string) => void) | undefined;
	if (!tenant && !options.urlExplicit) {
		console.error(
			orgSlugArg
				? `Opening Tedix OS to authorize organization "${orgSlugArg}"…`
				: "Opening Tedix OS to choose an organization…",
		);
		const selection = await selectWorkspaceInBrowser({
			openBrowser,
			...(orgSlugArg ? { organization: orgSlugArg } : {}),
			// The Mac app signs in so that agents on this Mac can do tasks.
			runTasks: process.env.TEDIX_DESKTOP_APP === "1",
		});
		orgSlugArg = selection.organization;
		selectedOrganizations = selection.organizations;
		selectedScopes = selection.scopes;
		continueLoginInBrowser = selection.continueInBrowser;
	}
	const requestedWorkspace = options.workspace;
	const targets = selectedOrganizations.length
		? selectedOrganizations
		: [{ organization: orgSlugArg ?? "", tenant: tenant ?? "" }];
	for (const [index, target] of targets.entries()) {
		let organizationName: string | undefined;
		if (selectedOrganizations.length) {
			console.error(
				`Resolving the gateway for organization "${target.organization}"…`,
			);
			const match = await resolvePublicCliWorkspace({
				slug: target.organization,
			});
			organizationName = match.name;
			options.url = match.gatewayUrl;
			options.urlExplicit = true;
			options.workspace = requestedWorkspace
				? index === 0
					? requestedWorkspace
					: `${requestedWorkspace}-${match.slug}`
				: match.slug;
		}
		const selectedTenant = target.tenant || undefined;
		const authorizationInExistingTab =
			index === 0 ? continueLoginInBrowser : undefined;
		const selectedProfile = multiOrganizationLogin
			? (options.oauthScopeProfile ?? "read")
			: selectedScopes
				? selectedScopes.includes("platform:admin")
					? "platform-admin"
					: selectedScopes.some((scope) => scope.endsWith(".admin"))
						? "admin"
						: selectedScopes.some(
									(scope) =>
										scope.endsWith(".write") || scope === "connections.execute",
							  )
							? "member"
							: "read"
				: options.oauthScopeProfile;
		const isDefaultGateway =
			options.url === DEFAULT_TEDIX_MCP_URL ||
			options.url === LOCAL_TEDIX_MCP_URL;
		const tedixHosted = isTedixHostedMcpUrl(options.url);
		const expectedTenant = tenant ?? selectedTenant;
		if (!multiOrganizationLogin)
			requireExplicitTedixLoginTenant({
				isTedixHosted: tedixHosted,
				urlExplicit: Boolean(options.urlExplicit),
				expectedTenant,
			});
		// Provisional label for the OAuth/discovery step only. The FINAL slot name
		// is derived from the token below (`resolveLoginWorkspaceName`), so we
		// never persist a slot literally named "default": the tenant a bare login
		// resolves to isn't known until the operator finishes the Descope consent.
		const provisionalWorkspace =
			options.workspace?.trim() ||
			(!isDefaultGateway
				? workspaceNameFromGateway(options.url)
				: tenant
					? workspaceNameFromOrg(tenant)
					: DEFAULT_WORKSPACE);
		const provider = new WorkspaceOAuthProvider({
			loadStored: false,
			scopeProfile:
				!multiOrganizationLogin && previous?.oauthScopeProfile
					? previous.oauthScopeProfile
					: selectedProfile,
			offerConsentChoices:
				multiOrganizationLogin && !options.oauthScopeProfile && !selectedScopes,
			...(selectedScopes ? { requestedScopes: selectedScopes } : {}),
			...(organizationName ? { organizationName } : {}),
			mcpUrl: options.url,
			workspace: provisionalWorkspace,
			...(expectedTenant ? { tenant: expectedTenant } : {}),
			...(authorizationInExistingTab
				? { openAuthorization: authorizationInExistingTab }
				: {}),
			...(tedixHosted
				? {
						staticClientId:
							process.env.TEDIX_OAUTH_CLIENT_ID ?? TEDIX_OAUTH_CLIENT_ID,
					}
				: {}),
		});
		console.error(
			authorizationInExistingTab
				? "Continuing authorization in the same browser tab…"
				: "Opening your browser to sign in to Tedix…",
		);
		let credential!: WorkspaceCredential;
		let tokenTenant: string | undefined;
		let workspace = provisionalWorkspace;
		try {
			await beginSdkOAuthLogin(provider, options.url, {
				commit: async (validatedCredential) => {
					const accessToken = validatedCredential.oauthTokens?.access_token;
					const claims = decodeJwtPayload(accessToken ?? "");
					if (multiOrganizationLogin && isInheritedConnectSignIn(claims)) {
						// Descope skipped the consent screen, so the token names no
						// organizations. Save the ones Connect reports for this sign-in;
						// mutate in place so the provider keeps them too.
						const selectionClient = new TedixHomeClient({
							url: options.url,
							headers: { Authorization: `Bearer ${accessToken}` },
						});
						try {
							validatedCredential.connectSelection = {
								consentId: claims?.dci as string,
								subject: claims?.sub as string,
								organizations: await readConnectSelection({
									client: selectionClient,
								}),
							};
						} catch (error) {
							throw new Error(
								`Tedix Connect did not accept this sign-in, which skipped choosing organizations. Credentials were not saved. (${errorText(error)})`,
							);
						} finally {
							await selectionClient.close();
						}
					}
					credential = validatedCredential;
					tokenTenant = credential.org;
					// Name the slot from the login's ACTUAL tenant (the token's `dct`), not
					// from a pre-consent guess. Every login lands in a slot named for its own
					// tenant, so two tenants can never collide in one "default" slot — the root
					// of the wrong-tenant-in-default footgun. Explicit --workspace still wins.
					workspace = resolveLoginWorkspaceName({
						explicit: options.workspace,
						gatewayUrl: options.url,
						isDefaultGateway,
						tokenTenant,
					});
					// Two different identities can derive the same name (e.g. every
					// `personal_*` org → "personal"). Warn before a blind upsert discards a
					// prior, different grant.
					const existing = readWorkspaceCredentials(workspace);
					if (
						reconnect &&
						(!existing ||
							existing.loginId !== previous?.loginId ||
							existing.mcpUrl !== previous.mcpUrl)
					)
						throw new Error(
							"The saved sign-in changed. Open Tedix and try again.",
						);
					if (
						reconnect &&
						previous?.loginId &&
						previous.loginId !== credential.loginId
					)
						throw new Error(
							`Use the same Tedix account to sign in again on this ${computer}.`,
						);
					if (
						existing &&
						tokenTenant &&
						existing.org &&
						existing.org !== tokenTenant
					) {
						console.error(
							`Warning: workspace "${workspace}" already holds a login for ${existing.org}; replacing it with ${tokenTenant}. Pass --workspace <name> to keep both.`,
						);
					}
					writeWorkspaceCredentials(
						workspace,
						{
							...credential,
							...(tokenTenant ? { org: tokenTenant } : {}),
						},
						undefined,
						reconnect ? (existing ?? undefined) : undefined,
					);
					setCurrentWorkspace(workspace);
				},
			});
		} catch (error) {
			if (targets.length > 1)
				console.error(
					`Authorization stopped at "${target.organization}". ${index} earlier ${index === 1 ? "organization was" : "organizations were"} saved; run \`tedix workspaces\` to inspect them.`,
				);
			throw error;
		}
		console.log(
			`Granted scopes: ${issuedOAuthScopes(credential)?.join(", ") ?? "(not reported by issuer)"}`,
		);
		if (multiOrganizationLogin) {
			const selected = selectedCliOrganizations(
				credential.oauthTokens?.access_token,
			);
			if (selected.length)
				console.log(`Selected organizations: ${selected.join(", ")}`);
		}
		// When the tenant has no friendly slug (an auto-generated Descope key), the
		// derived name is the raw key — usable but ugly; nudge toward --workspace.
		const rawKeyName = !options.workspace?.trim() && workspace === tokenTenant;
		console.log(
			`Logged in${credential.loginId ? ` as ${credential.loginId}` : ""} to workspace "${workspace}" (${credential.mcpUrl ?? options.url}). Credentials saved.${
				rawKeyName
					? `\nTip: this org has no friendly slug, so the workspace is named after its tenant id. Pass \`--workspace <name>\` next time for a nicer label.`
					: ""
			}`,
		);
	}
	if (targets.length > 1)
		console.log(
			`Authorized ${targets.length} organizations. Use \`tedix workspaces\` to switch between them.`,
		);
}
