import type { DirectoryWorkspaceRecord } from "@tedix/api-contract/contracts/directory";
import {
	buildCliLoginBrokerTarget,
	buildCliLoginReturnTarget,
	type CliLoginOrganizationSelection,
} from "@/account/cli-login-return";

/** The `tedix login` request carried in the `/cli/login` query string. */
export interface CliLoginRequest {
	port: string | null;
	state: string | null;
	requestedOrganization?: string;
	selectedOrganization?: string;
	selectedTenant?: string;
	batchSelections: CliLoginOrganizationSelection[];
	returnScopes: string[];
	/** The Mac app asks for a sign-in that can run tasks. */
	runTasks: boolean;
}

/** Where to send the browser next, or why the login cannot continue. */
export type CliLoginHandoff =
	| { organization: string; target: string }
	| { error: string };

const EXPIRED_LINK_ERROR =
	"This sign-in link is malformed or expired. Re-run `tedix login` in your terminal.";

export function readCliLoginRequest(search: string): CliLoginRequest {
	const params = new URLSearchParams(search);
	return {
		port: params.get("port"),
		requestedOrganization: params.get("organization")?.trim().toLowerCase(),
		selectedOrganization: params
			.get("selected_organization")
			?.trim()
			.toLowerCase(),
		selectedTenant: params.get("selected_tenant")?.trim(),
		batchSelections: params.getAll("batch_org").map((organization, index) => ({
			organization,
			tenant: params.getAll("batch_tenant")[index] ?? "",
		})),
		returnScopes: params.getAll("scope"),
		state: params.get("state"),
		runTasks: params.get("access") === "tasks",
	};
}

function isReadyMembership(
	items: readonly DirectoryWorkspaceRecord[],
	{ organization, tenant }: CliLoginOrganizationSelection,
): boolean {
	return items.some(
		(workspace) =>
			workspace.org.slug === organization &&
			workspace.org.descopeTenantId === tenant &&
			workspace.org.provisionComplete,
	);
}

/**
 * Hand one membership-validated organization to the central session broker,
 * which selects its tenant before returning to the CLI. The callback
 * revalidates the selection against the directory before the loopback handoff.
 */
export function cliLoginOrganizationHandoff(
	request: CliLoginRequest,
	organization: string,
	tenant: string,
): CliLoginHandoff {
	const target = buildCliLoginBrokerTarget({
		port: request.port,
		state: request.state,
		organization,
		tenant,
	});
	return target ? { organization, target } : { error: EXPIRED_LINK_ERROR };
}

/**
 * Resolve a request that already names its organization: either the broker
 * returned with a selection to hand back to the CLI, or the CLI asked for one
 * organization by slug.
 */
export function resolveRequestedCliLoginHandoff(
	request: CliLoginRequest & { requestedOrganization: string },
	items: readonly DirectoryWorkspaceRecord[],
): CliLoginHandoff {
	const { selectedOrganization, selectedTenant } = request;
	if (selectedOrganization && selectedTenant) {
		const selected = {
			organization: selectedOrganization,
			tenant: selectedTenant,
		};
		const selections =
			request.batchSelections.length > 0 ? request.batchSelections : [selected];
		const target =
			isReadyMembership(items, selected) &&
			selections.every((choice) => isReadyMembership(items, choice))
				? buildCliLoginReturnTarget({
						port: request.port,
						state: request.state,
						...selected,
						selections,
						...(request.returnScopes.length
							? { scopes: request.returnScopes }
							: {}),
					})
				: null;
		return target
			? { organization: selectedOrganization, target }
			: {
					error:
						"The selected organization is no longer available to this account.",
				};
	}
	const requested = items.find(
		(workspace) =>
			workspace.org.slug === request.requestedOrganization &&
			workspace.org.provisionComplete &&
			workspace.org.descopeTenantId,
	);
	if (!requested?.org.descopeTenantId) {
		return {
			error: `Organization "${request.requestedOrganization}" is not available to this account.`,
		};
	}
	return cliLoginOrganizationHandoff(
		request,
		requested.org.slug,
		requested.org.descopeTenantId,
	);
}

/**
 * Hand several organizations and the chosen scopes to the broker. Returns
 * `null` when the selection is incomplete, so the page stays on review.
 */
export function resolveCliLoginBatchHandoff(
	request: CliLoginRequest,
	items: readonly DirectoryWorkspaceRecord[],
	slugs: readonly string[],
	scopes: readonly string[],
): CliLoginHandoff | null {
	const selections = slugs.flatMap((slug) => {
		const org = items.find((item) => item.org.slug === slug)?.org;
		return org?.provisionComplete && org.descopeTenantId
			? [{ organization: org.slug, tenant: org.descopeTenantId }]
			: [];
	});
	const first = selections[0];
	if (!first || selections.length !== slugs.length || scopes.length === 0) {
		return null;
	}
	const target = buildCliLoginBrokerTarget({
		port: request.port,
		state: request.state,
		...first,
		selections,
		scopes,
	});
	return target
		? { organization: first.organization, target }
		: { error: EXPIRED_LINK_ERROR };
}
