import { getManagementClient } from "@tedix/auth/client";
import {
	fetchConnectionToken,
	fetchTenantConnectionToken,
} from "@tedix/auth/connections";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import type { Tedi } from "@tedix/db/schema/tedis";
import type { BaseContext } from "../context";

export type AuthTokenResolution =
	| { status: "resolved"; token: string }
	| { status: "none" }
	| { status: "unavailable"; detail: string };

export type ProbeTedi = Pick<Tedi, "organizationId" | "ownerUserId">;

export interface AuthTokenLookup {
	getOrganization: typeof getOrganizationById;
	fetchUserToken: (
		connectionId: string,
		userId: string,
	) => ReturnType<typeof fetchConnectionToken>;
	fetchTenantToken: (
		connectionId: string,
		tenantId: string,
	) => ReturnType<typeof fetchTenantConnectionToken>;
}

function descopeAuthTokenLookup(context: BaseContext): AuthTokenLookup {
	const client = getManagementClient({
		DESCOPE_PROJECT_ID: context.env.DESCOPE_PROJECT_ID,
		DESCOPE_MANAGEMENT_KEY: context.env.DESCOPE_MANAGEMENT_KEY,
		DESCOPE_BASE_URL: context.env.DESCOPE_BASE_URL,
	});
	return {
		getOrganization: getOrganizationById,
		fetchUserToken: (connectionId, userId) =>
			fetchConnectionToken(client, connectionId, userId),
		fetchTenantToken: (connectionId, tenantId) =>
			fetchTenantConnectionToken(client, connectionId, tenantId),
	};
}

function lookupUnavailable(error: unknown): AuthTokenResolution {
	const reason = error instanceof Error ? error.message : String(error);
	return {
		status: "unavailable",
		detail: `credential lookup unavailable: ${reason}`,
	};
}

/**
 * A failed token lookup is reported as `unavailable`, never as `none`: probing
 * without credentials would make a Descope outage look like the target server
 * rejecting auth.
 */
export async function resolveAuthToken(
	context: BaseContext,
	tedi: ProbeTedi | undefined,
	connectionId: string,
	scope: "tenant" | "user" = "tenant",
	lookup?: AuthTokenLookup,
): Promise<AuthTokenResolution> {
	if (!lookup && !context.env.DESCOPE_MANAGEMENT_KEY) return { status: "none" };
	const deps = lookup ?? descopeAuthTokenLookup(context);
	const toResolution = (
		token: { accessToken?: string } | null,
	): AuthTokenResolution =>
		token?.accessToken
			? { status: "resolved", token: token.accessToken }
			: { status: "none" };

	if (scope === "user") {
		if (!tedi?.ownerUserId) return { status: "none" };
		try {
			return toResolution(
				await deps.fetchUserToken(connectionId, tedi.ownerUserId),
			);
		} catch (error) {
			return lookupUnavailable(error);
		}
	}

	// tenant scope — look up org's descopeTenantId
	if (!tedi?.organizationId) return { status: "none" };
	const org = await deps.getOrganization(context.db, tedi.organizationId);
	if (!org?.descopeTenantId) return { status: "none" };

	try {
		let token = await deps.fetchTenantToken(connectionId, org.descopeTenantId);
		// Fallback to user-scoped if no tenant token
		if (!token && tedi.ownerUserId) {
			token = await deps.fetchUserToken(connectionId, tedi.ownerUserId);
		}
		return toResolution(token);
	} catch (error) {
		return lookupUnavailable(error);
	}
}
