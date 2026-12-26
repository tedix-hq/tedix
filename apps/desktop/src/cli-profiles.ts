export const CONNECT_URL = "https://connect.mcp.tedix.dev/mcp";

export const storedLoginEnv = {
	TEDIX_WORKSPACE: "",
	TEDIX_ORGANIZATION: "",
	TEDIX_MCP_URL: "",
	TEDIX_MCP_BEARER_TOKEN: "",
	TEDIX_MCP_API_KEY: "",
};

export interface CliProfile {
	name: string;
	org: string;
	mcpUrl: string;
}

export interface CliAuthStatus {
	workspace?: string;
	workspaces?: Array<Partial<CliProfile>>;
	wouldUse?: string;
	signInState?: "signed-in" | "needs-sign-in" | "expiring";
	signInReason?: string;
	signInExpiresAt?: string;
	renewalInProgress?: boolean;
	storedLogin?: {
		org?: string;
		loginId?: string;
		grantedScopes?: string[] | null;
		hasRefreshToken?: boolean;
		refreshInvalidated?: boolean;
		refreshExpiresAt?: string;
		accessToken?: {
			sub?: string;
			dct?: string;
			expiresAt?: string;
			selectedOrganizations?: string[];
		};
	} | null;
}

export function parseAuthStatus(output: string): CliAuthStatus {
	try {
		return JSON.parse(output) ?? {};
	} catch {
		return {};
	}
}

function hasValidStoredLogin(status: CliAuthStatus, now = Date.now()): boolean {
	const login = status.storedLogin;
	if (
		status.wouldUse !== "stored-login" ||
		status.signInState === "needs-sign-in" ||
		!login ||
		login.refreshInvalidated === true ||
		(login.refreshExpiresAt !== undefined &&
			!(Date.parse(login.refreshExpiresAt) >= now)) ||
		(login.hasRefreshToken === false &&
			login.accessToken?.expiresAt !== undefined &&
			!(Date.parse(login.accessToken.expiresAt) >= now))
	)
		return false;
	return true;
}

export function savedProfiles(status: CliAuthStatus): CliProfile[] {
	return (status.workspaces ?? []).flatMap((row) => {
		const { name, org, mcpUrl } = row;
		if (!name || !mcpUrl) return [];
		if (name === status.workspace && sharedProfile({ mcpUrl })) {
			return hasValidStoredLogin(status)
				? connectOrganizations(status).map((org) => ({ name, mcpUrl, org }))
				: [];
		}
		return org ? [{ name, mcpUrl, org }] : [];
	});
}

export function sharedProfile(profile: Pick<CliProfile, "mcpUrl">): boolean {
	return (
		profile.mcpUrl ===
		(process.env.TEDIX_CONNECT_MCP_URL?.trim() || CONNECT_URL)
	);
}

function connectOrganizations(status: CliAuthStatus): string[] {
	const claims = status.storedLogin?.accessToken;
	const selected = claims?.selectedOrganizations;
	if (
		!Array.isArray(selected) ||
		selected.length > 10 ||
		new Set(selected).size !== selected.length ||
		selected.some((org) => typeof org !== "string" || !org || org.length > 256)
	)
		return [];
	const defaultOrg = claims?.dct;
	return defaultOrg && selected.includes(defaultOrg)
		? [defaultOrg, ...selected.filter((org) => org !== defaultOrg)]
		: selected;
}

export function hasStoredProfileLogin(
	status: CliAuthStatus,
	profile: CliProfile,
): boolean {
	const login = status.storedLogin;
	if (
		status.workspace !== profile.name ||
		!login ||
		!hasValidStoredLogin(status)
	)
		return false;
	return sharedProfile(profile)
		? connectOrganizations(status).includes(profile.org)
		: (login.org ?? login.accessToken?.dct) === profile.org;
}

/**
 * Whether a saved sign-in may hand tasks to agents on this Mac. Setting up an
 * agent needs write access to work; an unreported list is not held against it.
 */
export function allowsTasks(status: CliAuthStatus): boolean {
	const granted = status.storedLogin?.grantedScopes;
	return !granted || granted.includes("mcp:work.write");
}

export function profileArgs(profile: CliProfile): string[] {
	return [
		"--workspace",
		profile.name,
		...(sharedProfile(profile) ? ["--organization", profile.org] : []),
	];
}
