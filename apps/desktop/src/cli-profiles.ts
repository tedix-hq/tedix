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
	storedLogin?: {
		org?: string;
		loginId?: string;
		refreshExpiresAt?: string;
		accessToken?: { sub?: string; dct?: string };
	} | null;
}

export function parseAuthStatus(output: string): CliAuthStatus {
	try {
		return JSON.parse(output) ?? {};
	} catch {
		return {};
	}
}

export function savedProfiles(status: CliAuthStatus): CliProfile[] {
	return (status.workspaces ?? []).filter((row): row is CliProfile =>
		Boolean(row.name && row.org && row.mcpUrl),
	);
}

export function sharedProfile(profile: CliProfile): boolean {
	return (
		profile.mcpUrl ===
		(process.env.TEDIX_CONNECT_MCP_URL?.trim() || CONNECT_URL)
	);
}

export function profileArgs(profile: CliProfile): string[] {
	return [
		"--workspace",
		profile.name,
		...(sharedProfile(profile) ? ["--organization", profile.org] : []),
	];
}
