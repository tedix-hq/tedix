import { getManagementClient } from "@tedix/auth/client";
import {
	fetchConnectionTokenByScopes,
	fetchTenantConnectionTokenByScopes,
} from "@tedix/auth/connection-token-scopes";
import { getOrganizationDescopeTenantId } from "@tedix/db/queries/organizations/records";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";

const DRIVE_READ_SCOPE = "https://www.googleapis.com/auth/drive.readonly";

export function metadataUrl(fileId: string): string {
	const url = new URL(
		`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`,
	);
	url.searchParams.set("fields", "id,name,mimeType,modifiedTime,version");
	url.searchParams.set("supportsAllDrives", "true");
	return url.href;
}

export function mediaUrl(fileId: string): string {
	const url = new URL(
		`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`,
	);
	url.searchParams.set("alt", "media");
	url.searchParams.set("supportsAllDrives", "true");
	return url.href;
}

export function driveReadError(status: number): Error {
	if (status === 401 || status === 403) {
		return createError(
			ErrorCodes.FORBIDDEN,
			"The Google Drive connection cannot read this PDF. Reconnect a Drive REST-capable credential with file access.",
		);
	}
	if (status === 404) {
		return createError(ErrorCodes.NOT_FOUND, "Google Drive PDF not found");
	}
	return createError(
		ErrorCodes.BAD_GATEWAY,
		`Google Drive read failed (HTTP ${status})`,
	);
}

export async function resolveDriveToken(
	context: BaseContext,
	resource: OsWorkspaceResourceRow,
	requiredScopes: string[],
): Promise<string | null> {
	const userId = context.descopeUserId ?? context.user?.sub ?? "";
	if (resource.connectionScope !== "tenant" && !userId) return null;

	const tenantId = await getOrganizationDescopeTenantId(
		context.db,
		resource.organizationId,
	);
	if (!tenantId) return null;
	const client = getManagementClient(context.env);
	const scopes =
		requiredScopes.length > 0 ? requiredScopes : [DRIVE_READ_SCOPE];
	const token =
		resource.connectionScope === "tenant"
			? await fetchTenantConnectionTokenByScopes(
					client,
					resource.providerId,
					tenantId,
					scopes,
				)
			: await fetchConnectionTokenByScopes(
					client,
					resource.providerId,
					userId,
					scopes,
					tenantId,
				);
	return token?.accessToken ?? null;
}
