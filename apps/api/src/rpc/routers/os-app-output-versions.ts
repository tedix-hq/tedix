import { AppRuntimeOutputVersionsSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { resolveOsWorkspaceContentViewer } from "../../services/os-workspace-visibility";
import {
	getOsOutputInWorkspace,
	listOsOutputs,
	readOutputRevisionRow,
} from "../../services/workspace-output-storage-reads";
import { canReadDerivedRevision } from "./os-output-access";
import { requireWorkspace } from "./workspace-guards";
import { queryDb } from "./workspace-request-context";
import type { BaseContext } from "../orpc";

const pageSize = 50;

/** A manifest grant can list version metadata, but only inside this app's workspace. */
export async function readWorkspaceAppOutputVersions(
	context: BaseContext,
	workspaceId: string,
	input: unknown,
) {
	const args = AppRuntimeOutputVersionsSchema.parse(input);
	const workspace = await requireWorkspace(context, workspaceId);
	const scope = { organizationId: workspace.organizationId, workspaceId };
	const db = queryDb(context);
	const list =
		args.view === "list"
			? await listOsOutputs(
					db,
					scope,
					await resolveOsWorkspaceContentViewer(context),
					{ status: "active", limit: pageSize + 1, offset: args.offset },
					workspace,
				)
			: [];
	const candidates =
		args.view === "list"
			? list
					.slice(0, pageSize)
					.map((file) => ({ file, revisionId: file.currentRevisionId }))
			: await Promise.all(
					args.files.map(async ({ outputId, revisionId }) => ({
						file: await getOsOutputInWorkspace(db, scope, outputId),
						revisionId,
					})),
				);
	const ids = candidates.flatMap(({ file }) => (file ? [file.id] : []));
	const uploads = new Set(
		(ids.length ? await listOsWorkspaceResources(db, { ...scope, ids }) : [])
			.filter(
				(resource) =>
					resource.providerId === "tedix" && resource.resourceType === "file",
			)
			.map((resource) => resource.id),
	);
	const files = await Promise.all(
		candidates.map(async ({ file, revisionId }) => {
			if (!file || !revisionId || file.workspaceId !== workspaceId) return null;
			const revision = await readOutputRevisionRow(db, {
				...scope,
				revisionId,
			});
			if (
				revision?.outputId !== file.id ||
				!(await canReadDerivedRevision(context, revision))
			)
				return null;
			return {
				outputId: file.id,
				revisionId,
				revision: revision.revision,
				title: file.title,
				folder: file.folderPath,
				kind: uploads.has(file.id) ? "upload" : file.kind,
				status: file.status,
			};
		}),
	);
	return {
		files: files.filter((file) => file !== null),
		nextOffset:
			args.view === "list" && list.length > pageSize && args.offset < 10000
				? args.offset + pageSize
				: null,
	};
}
