import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import { updateOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { mapWorkspace } from "./os-workspaces-shared";
import {
	buildDeliveryUrl,
	deleteCfImage,
	extractImageId,
	uploadImageBytes,
} from "../../lib/cf-images";
import {
	checkOsWorkspaceIcon,
	decodeOsWorkspaceIcon,
} from "../../services/os-workspace-icon";
import {
	authorOs,
	queryDb,
	requireWorkspace,
} from "./workspace-library-guards";

const ICON_EXTENSIONS = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/svg+xml": "svg",
} as const;

async function saveIconUrl(
	context: BaseContext,
	workspace: Pick<OsWorkspaceRow, "id" | "iconUrl">,
	iconUrl: string | null,
) {
	const row = await updateOsWorkspace(
		queryDb(context),
		{
			organizationId: requireOrgId(context),
			workspaceId: workspace.id,
			expectedIconUrl: workspace.iconUrl,
		},
		{ iconUrl },
	);
	if (!row) {
		throw createError(
			ErrorCodes.CONFLICT,
			"The workspace icon changed. Try again.",
		);
	}
	return row;
}

/** Best-effort: a stale stored image costs storage, never correctness. */
async function deleteStoredIcon(context: BaseContext, iconUrl: string | null) {
	const imageId = extractImageId(iconUrl);
	if (imageId) await deleteCfImage(context.env, imageId).catch(() => {});
}

export const setIcon = authorOs.workspaces.setIcon.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const decoded = decodeOsWorkspaceIcon(input.fileData);
		if (!decoded) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The image is not valid base64",
			);
		}
		const checked = checkOsWorkspaceIcon(decoded, input.contentType);
		if (!checked.ok) {
			throw createError(ErrorCodes.BAD_REQUEST, checked.reason);
		}
		const { id } = await uploadImageBytes(
			context.env,
			checked.bytes.slice().buffer,
			{
				filename: `workspace-icon.${ICON_EXTENSIONS[input.contentType]}`,
				contentType: input.contentType,
				metadata: {
					entityType: "os_workspace",
					entityId: workspace.id,
					organizationId: workspace.organizationId,
				},
			},
		);
		const row = await saveIconUrl(
			context,
			workspace,
			buildDeliveryUrl(context.env.CF_ACCOUNT_HASH, id),
		).catch(async (error: unknown) => {
			await deleteCfImage(context.env, id).catch(() => {});
			throw error;
		});
		await deleteStoredIcon(context, workspace.iconUrl);
		return { workspace: mapWorkspace(row) };
	},
);

export const removeIcon = authorOs.workspaces.removeIcon.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		if (!workspace.iconUrl) return { workspace: mapWorkspace(workspace) };
		const row = await saveIconUrl(context, workspace, null);
		await deleteStoredIcon(context, workspace.iconUrl);
		return { workspace: mapWorkspace(row) };
	},
);
