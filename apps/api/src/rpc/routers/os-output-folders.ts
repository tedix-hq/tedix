import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { OS_OUTPUT_FOLDER_PATH_MAX_LENGTH } from "@tedix/api-contract/utils/os-output-limits";
import {
	deleteOsOutputFolder,
	renameOsOutputFolder,
	updateOsOutput,
} from "../../services/workspace-output-storage-writes";
import { listOsOutputFolders } from "../../services/workspace-output-storage-reads";
import { mapOsOutputRow } from "../../services/os-output-library";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { queryDb } from "./workspace-request-context";
import { requireOutput, requireWorkspace } from "./workspace-guards";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);

export const outputsPin = authorOs.outputs.pin.handler(
	async ({ input, context }) => {
		const output = await requireOutput(context, input.outputId);
		const row = await updateOsOutput(
			queryDb(context),
			{
				organizationId: output.organizationId,
				workspaceId: context.workspaceFileSourceId,
				outputId: output.id,
			},
			{ pinnedAt: input.pinned ? new Date().toISOString() : null },
		);
		if (!row) throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
		return { output: mapOsOutputRow(row) };
	},
);

export const outputsSetFolder = authorOs.outputs.setFolder.handler(
	async ({ input, context }) => {
		const output = await requireOutput(context, input.outputId);
		const row = await updateOsOutput(
			queryDb(context),
			{
				organizationId: output.organizationId,
				workspaceId: context.workspaceFileSourceId,
				outputId: output.id,
			},
			{ folderPath: input.folderPath },
		);
		if (!row) throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
		return { output: mapOsOutputRow(row) };
	},
);

export const outputsListFolders = readOs.outputs.listFolders.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		return {
			items: await listOsOutputFolders(queryDb(context), {
				organizationId: workspace.organizationId,
				workspaceId: workspace.id,
			}),
		};
	},
);

export const outputsRenameFolder = authorOs.outputs.renameFolder.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const moved = await renameOsOutputFolder(
			queryDb(context),
			{
				organizationId: workspace.organizationId,
				workspaceId: workspace.id,
			},
			input.from,
			input.to,
		);
		if (moved === null)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`This rename would make a folder path longer than ${OS_OUTPUT_FOLDER_PATH_MAX_LENGTH} characters.`,
			);
		return { moved };
	},
);

export const outputsDeleteFolder = authorOs.outputs.deleteFolder.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		return {
			moved: await deleteOsOutputFolder(
				queryDb(context),
				{
					organizationId: workspace.organizationId,
					workspaceId: workspace.id,
				},
				input.path,
			),
		};
	},
);
