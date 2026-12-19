import { DESCOPE_MANAGEMENT_BASE_URL } from "./types.ts";

export interface AihEnv {
	DESCOPE_PROJECT_ID: string;
	DESCOPE_MANAGEMENT_KEY: string;
	/** Optional Descope API base URL override. Defaults to https://api.descope.com. */
	DESCOPE_BASE_URL?: string;
}

export function descopeAihUrl(
	env: Pick<AihEnv, "DESCOPE_BASE_URL">,
	path: string,
): string {
	return `${env.DESCOPE_BASE_URL ?? DESCOPE_MANAGEMENT_BASE_URL}${path}`;
}
