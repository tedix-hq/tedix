import {
	descopeManagementFetch,
	type DescopeManagementAuth,
} from "./descope-fetch.ts";
import { DESCOPE_DEFAULT_BASE_URL } from "./types.ts";
import { trimTrailingSlashes } from "./utils.ts";

export interface DescopeConnectionManagementEnv extends DescopeManagementAuth {
	DESCOPE_BASE_URL?: string;
}

export function descopeManagementAuthHeader(
	env: DescopeConnectionManagementEnv,
): string {
	return `Bearer ${env.DESCOPE_PROJECT_ID}:${env.DESCOPE_MANAGEMENT_KEY}`;
}

export function descopeManagementUrl(
	env: DescopeConnectionManagementEnv,
	path: string,
): string {
	const baseUrl = trimTrailingSlashes(
		env.DESCOPE_BASE_URL || DESCOPE_DEFAULT_BASE_URL,
	);
	return `${baseUrl}${path}`;
}

async function parseDescopeManagementJson(
	response: Response,
): Promise<unknown> {
	const text = await response.text().catch(() => "");
	if (!text) return {};
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return {};
	}
}

export async function postDescopeManagementJson(
	env: DescopeConnectionManagementEnv,
	path: string,
	body: Record<string, unknown>,
	operation: string,
): Promise<unknown> {
	const response = await descopeManagementFetch(env, {
		url: descopeManagementUrl(env, path),
		method: "POST",
		body,
		idempotent: false,
		errorPrefix: `${operation} failed`,
	});
	return parseDescopeManagementJson(response);
}

export async function getDescopeManagementJson(
	env: DescopeConnectionManagementEnv,
	path: string,
	operation: string,
): Promise<unknown> {
	const response = await descopeManagementFetch(env, {
		url: descopeManagementUrl(env, path),
		method: "GET",
		idempotent: true,
		errorPrefix: `${operation} failed`,
	});
	return parseDescopeManagementJson(response);
}

export function assertDescopeOk(
	response: { ok?: boolean; error?: unknown },
	operation: string,
): void {
	if (response.ok) return;
	const detail =
		response.error instanceof Error
			? response.error.message
			: typeof response.error === "string"
				? response.error
				: JSON.stringify(response.error ?? response);
	throw new Error(`${operation} failed: ${detail}`);
}
