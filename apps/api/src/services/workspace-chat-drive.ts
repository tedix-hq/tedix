import {
	WorkspaceChatDriveInputSchema,
	type WorkspaceChatDriveResult,
} from "@tedix/api-contract/schemas/os-workspace-resources";
import { personalResourceScopesCover } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import {
	getConnectionInstance,
	listConnectionInstances,
} from "@tedix/db/queries/connection-instances";
import { getOrganizationDescopeTenantId } from "@tedix/db/queries/organizations/records";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import { createContext } from "../rpc/context";
import { createError, ErrorCodes, type BaseContext } from "../rpc/orpc";
import { fetchNamedConnection } from "../rpc/routers/connections/connection-candidates";
import { evaluateOwnAccess, ownAccessRefusal } from "./connection-access-check";
import {
	listWorkspaceDriveFiles,
	readWorkspaceDriveFile,
} from "./os-workspace-drive-read";
import { requireReadableWorkspaceResource } from "./os-workspace-resource-read-authority";
import { requireWorkspaceConnectionReader } from "./workspace-connection-read";
import { queryWorkspaceResource } from "./workspace-resource-storage";

const DRIVE_PROVIDER = "google-drive";
const DRIVE_READ_SCOPE = "https://www.googleapis.com/auth/drive.readonly";

async function exactDriveToken(
	context: BaseContext,
	owner: { userId: string } | { organizationId: string; tenantId: string },
	instanceId: string,
	scopes: string[],
) {
	const account = await getConnectionInstance(
		context.db,
		owner,
		instanceId,
		DRIVE_PROVIDER,
	);
	if (!account?.tokenIds.length || !account.tokenSub)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The selected Drive account is disconnected.",
		);
	// Named lookup also refuses an account-level resource allowlist unless the
	// request can prove that allowlist. Folder attachment alone cannot do so.
	const token = await fetchNamedConnection(
		context,
		owner,
		DRIVE_PROVIDER,
		instanceId,
		scopes,
	);
	if (
		!token?.id ||
		!account.tokenIds.includes(token.id) ||
		token.tokenSub !== account.tokenSub ||
		!personalResourceScopesCover(token.scopes ?? [], scopes) ||
		(token.expiresAt && Number(token.expiresAt) <= Date.now() / 1000)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The selected Drive credential changed or expired.",
		);
	return token.accessToken;
}

async function resolveChatDriveToken(
	context: BaseContext,
	userId: string,
	resource: OsWorkspaceResourceRow,
	requiredScopes: string[],
) {
	const scopes = requiredScopes.length ? requiredScopes : [DRIVE_READ_SCOPE];
	const { connectionInstanceId, organizationId } = resource;
	if (!connectionInstanceId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Relink the Drive resource to a specific account.",
		);
	if (resource.connectionScope === "user") {
		if (resource.personalOwnerUserId !== userId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the owner of the linked personal Drive account can read this resource.",
			);
		return exactDriveToken(context, { userId }, connectionInstanceId, scopes);
	}
	if (resource.connectionScope !== "tenant")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"This Drive account type is unavailable.",
		);
	const tenantId = await getOrganizationDescopeTenantId(
		context.db,
		organizationId,
	);
	if (!tenantId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The organization Drive account is unavailable.",
		);
	const access = await evaluateOwnAccess(context, userId, resource);
	if (access.denied)
		throw createError(
			ErrorCodes.FORBIDDEN,
			ownAccessRefusal(DRIVE_PROVIDER, access.outcome),
		);
	const sharedToken = await exactDriveToken(
		context,
		{ organizationId, tenantId },
		connectionInstanceId,
		scopes,
	);
	if (!access.setting?.checkEachPersonsAccess) return sharedToken;

	// Use the reader's Drive permissions for the folder and every returned file.
	// Access to the folder alone does not establish access to a limited-access child.
	const ownAccount = (
		await listConnectionInstances(context.db, { userId })
	).find(
		(account) =>
			account.providerId === DRIVE_PROVIDER &&
			account.tokenIds.length > 0 &&
			account.tokenSub,
	);
	if (!ownAccount)
		throw createError(
			ErrorCodes.FORBIDDEN,
			ownAccessRefusal(DRIVE_PROVIDER, "no_linked_account"),
		);
	return exactDriveToken(context, { userId }, ownAccount.id, scopes);
}

/** Only the dedicated workspace service binding can assert a turn's sender. */
export async function readWorkspaceChatDrive(
	env: CloudflareEnv,
	input: unknown,
): Promise<WorkspaceChatDriveResult> {
	const parsed = WorkspaceChatDriveInputSchema.safeParse(input);
	if (!parsed.success)
		return {
			status: "refused",
			message:
				"Supply a linked Drive resource and valid list or range arguments.",
		};
	const { organizationId, workspaceId, userId, request } = parsed.data;
	const scope = { organizationId, workspaceId };
	const context = createContext(
		new Request("https://api.internal/workspace-drive-read"),
		env,
	);
	context.organizationId = organizationId;
	context.authType = "service-binding";
	try {
		const workspace = await getOsWorkspace(context.db, scope);
		if (workspace?.status !== "active")
			return { status: "refused", message: "This workspace is unavailable." };
		await requireWorkspaceConnectionReader(context.db, scope, userId);
		const row = await queryWorkspaceResource(context.db, "get", {
			...scope,
			resourceId: request.args.resourceId,
		});
		const authorized = requireReadableWorkspaceResource(
			row,
			DRIVE_PROVIDER,
			request.operation === "list" ? ["folder"] : ["file", "folder"],
		);
		const resolveToken = () =>
			resolveChatDriveToken(
				context,
				userId,
				authorized.resource,
				authorized.requiredScopes,
			);
		return request.operation === "list"
			? {
					status: "listed",
					result: await listWorkspaceDriveFiles(
						context,
						{ ...request.args, ...authorized },
						{ resolveToken },
					),
				}
			: {
					status: "read",
					result: await readWorkspaceDriveFile(
						context,
						{ ...request.args, ...authorized },
						{ resolveToken },
					),
				};
	} catch (error) {
		const readable =
			error instanceof Error &&
			"code" in error &&
			(error.code === "BAD_REQUEST" ||
				error.code === "FORBIDDEN" ||
				error.code === "NOT_FOUND" ||
				error.code === "CONFLICT" ||
				error.code === "UNPROCESSABLE_CONTENT");
		return {
			status: "refused",
			message: readable
				? error.message
				: "The Drive read could not be completed. Check the linked resource and try again.",
		};
	}
}
