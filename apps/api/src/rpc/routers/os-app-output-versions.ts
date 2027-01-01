import { ORPCError } from "@orpc/server";
import { readWorkspaceFileManifest } from "../../lib/workspace-file-manifest";
import { requireOrgId } from "../org-scope";
import { AppRuntimeOutputVersionsSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import { pinOsGadgetOutputRevisions } from "@tedix/db/queries/os-workspaces/gadget-output-pins";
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
import { type BaseContext, createError, ErrorCodes } from "../orpc";

const pageSize = 50;

/** A manifest grant can list version metadata, but only inside this app's workspace. */
export async function readWorkspaceAppOutputVersions(
	context: BaseContext,
	app: {
		workspaceId: string;
		gadgetId: string;
		mayPin: boolean;
		/** Passed only after checking the current published app grant and membership. */
		ownPhotoUploaderId?: string;
	},
	input: unknown,
) {
	const args = AppRuntimeOutputVersionsSchema.parse(input);
	if (args.view === "pin" && !app.mayPin)
		throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
	const { workspaceId } = app;
	const workspace = await requireWorkspace(context, workspaceId).catch(
		(error: unknown) => {
			if (
				args.view === "resolve" &&
				app.ownPhotoUploaderId &&
				error instanceof ORPCError &&
				error.code === ErrorCodes.NOT_FOUND
			)
				return undefined;
			throw error;
		},
	);
	const scope = { organizationId: requireOrgId(context), workspaceId };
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
		(ids.length
			? await listOsWorkspaceResources(db, {
					...scope,
					ids,
					...(workspace ? {} : { status: "active" }),
				})
			: []
		)
			.filter(
				(resource) =>
					resource.providerId === "tedix" && resource.resourceType === "file",
			)
			.map((resource) => resource.id),
	);
	const found = await Promise.all(
		candidates.map(async ({ file, revisionId }) => {
			if (!file || !revisionId || file.workspaceId !== workspaceId) return null;
			if (!workspace) {
				// Only the original revision of a new photo uploaded by this
				// person through this app can bypass the workspace Files view.
				if (
					file.status !== "active" ||
					revisionId !== file.id ||
					!uploads.has(file.id)
				)
					return null;
				const photo = await readWorkspaceFileManifest(
					context.env,
					scope.organizationId,
					workspaceId,
					file.id,
				);
				if (
					photo?.appPhoto?.gadgetId !== app.gadgetId ||
					photo.createdByKind !== "user" ||
					photo.createdById !== app.ownPhotoUploaderId
				)
					return null;
			}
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
	let files = found.filter((file) => file !== null);
	if (args.view === "pin") {
		await pinOsGadgetOutputRevisions(
			db,
			{ organizationId: scope.organizationId, gadgetId: app.gadgetId },
			files,
		);
		// Cleanup may have removed a version just before its pin was saved.
		const kept = await Promise.all(
			files.map(({ revisionId }) =>
				readOutputRevisionRow(db, { ...scope, revisionId }),
			),
		);
		files = files.filter((_, index) => kept[index]);
	}
	return {
		files,
		nextOffset:
			args.view === "list" && list.length > pageSize && args.offset < 10000
				? args.offset + pageSize
				: null,
	};
}
