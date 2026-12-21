import { z } from "zod";
import { getManagementClient } from "@tedix/auth/client";
import { fetchTenantConnectionTokenByScopes } from "@tedix/auth/connection-token-scopes";
import { getOrganizationDescopeTenantId } from "@tedix/db/queries/organizations/records";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import { OsWorkspaceDriveFileSchema } from "@tedix/api-contract/schemas/os-workspace-resources";
import { resolveWorkspacePersonalReadCredential } from "./os-workspace-resource-read-authority";
import { createError, ErrorCodes, type BaseContext } from "../rpc/orpc";

export const FILE_ID = /^[A-Za-z0-9_-]{1,255}$/;
export const FOLDER = "application/vnd.google-apps.folder";
export const FIELDS =
	"id,name,mimeType,modifiedTime,version,parents,trashed,exportLinks";
export const metadataSchema = OsWorkspaceDriveFileSchema.extend({
	modifiedTime: z.string().nullable().default(null),
	version: z.string().nullable().default(null),
	parents: z.array(z.string()).default([]),
	trashed: z.boolean().default(false),
	exportLinks: z.record(z.string(), z.string()).default({}),
});
type Metadata = z.infer<typeof metadataSchema>;
export type BoundInput = {
	resource: OsWorkspaceResourceRow;
	requiredScopes: string[];
};
export type Dependencies = {
	resolveToken?: () => Promise<string | null>;
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
};

export async function deadline<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() =>
						reject(
							createError(
								ErrorCodes.BAD_GATEWAY,
								"Google Drive request timed out",
							),
						),
					ms,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

export async function driveClient(
	context: BaseContext,
	input: BoundInput,
	deps: Dependencies,
) {
	if (!FILE_ID.test(input.resource.providerResourceId))
		throw createError(ErrorCodes.BAD_REQUEST, "Invalid bound Drive object ID");
	if (input.resource.providerAccess?.canRead === false)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Workspace resource does not allow reads",
		);
	const scopes = input.requiredScopes.length
		? input.requiredScopes
		: ["https://www.googleapis.com/auth/drive.readonly"];
	let token: string | null;
	if (deps.resolveToken) token = await deps.resolveToken();
	else if (input.resource.connectionScope === "user")
		token = await resolveWorkspacePersonalReadCredential(
			context,
			input.resource,
			scopes,
		);
	else {
		const tenant = await getOrganizationDescopeTenantId(
			context.db,
			input.resource.organizationId,
		);
		token = tenant
			? ((
					await fetchTenantConnectionTokenByScopes(
						getManagementClient(context.env),
						input.resource.providerId,
						tenant,
						scopes,
					)
				)?.accessToken ?? null)
			: null;
	}
	if (!token)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"No scoped Google Drive connection is available",
		);
	const timeoutMs = deps.timeoutMs ?? 15000;
	const request = async (
		path: string,
		params: Record<string, string>,
		headers: Record<string, string> = {},
	) => {
		const url = new URL(`https://www.googleapis.com/drive/v3/${path}`);
		for (const [key, value] of Object.entries(params))
			url.searchParams.set(key, value);
		const response = await deadline(
			(deps.fetchImpl ?? fetch)(url.href, {
				headers: { Authorization: `Bearer ${token}`, ...headers },
				signal: AbortSignal.timeout(timeoutMs),
				redirect: "manual",
			}),
			timeoutMs,
		);
		if (!response.ok) {
			await response.body?.cancel();
			throw createError(
				response.status === 404
					? ErrorCodes.NOT_FOUND
					: response.status === 401 || response.status === 403
						? ErrorCodes.FORBIDDEN
						: response.status === 416
							? ErrorCodes.BAD_REQUEST
							: ErrorCodes.BAD_GATEWAY,
				`Google Drive read failed (HTTP ${response.status})`,
			);
		}
		return response;
	};
	const metadata = async (fileId: string) => {
		const response = await request(`files/${fileId}`, {
			fields: FIELDS,
			supportsAllDrives: "true",
		});
		const parsed = metadataSchema.safeParse(
			await deadline(response.json(), timeoutMs),
		);
		if (!parsed.success || parsed.data.id !== fileId || parsed.data.trashed)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Readable Drive object not found",
			);
		return parsed.data;
	};
	return { request, metadata, timeoutMs };
}

export function fileSummary(file: Metadata) {
	return OsWorkspaceDriveFileSchema.parse(file);
}

export function checkBoundFile(
	resource: OsWorkspaceResourceRow,
	file: Metadata,
) {
	if (
		resource.resourceType === "folder"
			? !file.parents.includes(resource.providerResourceId)
			: file.id !== resource.providerResourceId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"File is outside the connected Drive resource",
		);
	if (file.mimeType === FOLDER)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Choose a file directly inside the connected folder",
		);
}
