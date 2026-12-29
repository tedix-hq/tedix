import { listBoundOutputEditorIds } from "../../services/os-output-editor-binding";
import { upgradeStaleOutputEditor } from "../../services/os-output-editor-upgrade";
import { AppRuntimeFilesSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import {
	getOsGadgetCodeHash,
	getOsGadgetRevision,
} from "@tedix/db/queries/os-workspaces/gadget-revisions";
import {
	getOsWorkspaceDefaultAppId,
	listOsGadgets,
	searchOsWorkspaceApps,
} from "@tedix/db/queries/os-workspaces/gadgets";
import { osGadgetCodeSha256 } from "@tedix/db/queries/os-workspaces/gadget-code";
import { readOsGadgetCode } from "../../services/gadget-code-archive";
import { mapGadget, mapGadgetRevision } from "./workspace-mappers";
import { queryDb } from "./workspace-request-context";
import { requireGadget, requireWorkspace } from "./workspace-guards";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { readOs } from "./os-workspace-gadgets";
import { osWorkspaceDisplayName } from "@tedix/db/queries/os-workspaces/display-name";

export const gadgetsSearch = readOs.gadgets.search.handler(
	async ({ input, context }) => {
		const { resolveOsWorkspaceContentViewer } =
			await import("../../services/os-workspace-visibility");
		const items = await searchOsWorkspaceApps(
			queryDb(context),
			requireOrgId(context),
			await resolveOsWorkspaceContentViewer(context),
			input,
		);
		return {
			items: items.map((item) => ({
				...item,
				workspaceName: osWorkspaceDisplayName(item.workspaceName),
			})),
		};
	},
);

export const gadgetsList = readOs.gadgets.list.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const db = queryDb(context);
		const scope = {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
		};
		const list = async () =>
			listOsGadgets(db, scope.organizationId, {
				workspaceId: workspace.id,
				status: input.status,
				excludeIds: input.excludeOutputEditors
					? await listBoundOutputEditorIds(db, scope)
					: undefined,
				limit: input.limit + 1,
				offset: input.offset,
			});
		const [rows, defaultAppId] = await Promise.all([
			list(),
			getOsWorkspaceDefaultAppId(db, workspace.organizationId, workspace.id),
		]);
		return {
			items: rows.slice(0, input.limit).map(mapGadget),
			defaultAppId,
			truncated: rows.length > input.limit,
			nextOffset:
				rows.length > input.limit ? (input.offset ?? 0) + input.limit : null,
		};
	},
);

export const gadgetsGet = readOs.gadgets.get.handler(
	async ({ input, context }) => {
		let gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		let currentRevision = gadget.currentRevisionId
			? await getOsGadgetRevision(queryDb(context), {
					organizationId: gadget.organizationId,
					revisionId: gadget.currentRevisionId,
				})
			: undefined;
		// A stale Doc, Sheet or Slides editor is brought current before it is
		// served, wherever the gadget was opened from; anything else answers
		// with the revision it found.
		if (currentRevision) {
			const upgraded = await upgradeStaleOutputEditor(
				context,
				gadget,
				currentRevision,
			);
			if (upgraded) {
				gadget = upgraded.gadget;
				currentRevision = upgraded.revision;
			}
		}
		return {
			gadget: mapGadget(gadget),
			currentRevision: currentRevision
				? mapGadgetRevision(currentRevision)
				: null,
		};
	},
);

export const gadgetsGetCode = readOs.gadgets.getCode.handler(
	async ({ input, context }) => {
		const gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		const db = queryDb(context);
		const revisionId = input.revisionId ?? gadget.currentRevisionId;
		if (!revisionId) return { code: null };
		const revision = await getOsGadgetRevision(db, {
			organizationId: gadget.organizationId,
			revisionId,
		});
		if (!revision || revision.gadgetId !== gadget.id)
			throw createError(ErrorCodes.NOT_FOUND, "OS app revision not found");
		const scope = {
			organizationId: gadget.organizationId,
			revisionId: revision.id,
		};
		// A caller that already holds these files gets the hash alone; the
		// files themselves are not read from the database.
		if (input.knownFilesSha256?.length) {
			const known = await getOsGadgetCodeHash(db, scope);
			if (!known) return { code: null };
			if (
				known.filesSha256 &&
				input.knownFilesSha256.includes(known.filesSha256)
			)
				return {
					manifest: mapGadgetRevision(revision).manifest,
					code: {
						revisionId: revision.id,
						revision: revision.revision,
						filesSha256: known.filesSha256,
						codeLength: known.codeLength,
						createdAt: known.createdAt,
					},
				};
		}
		const row = await readOsGadgetCode(
			db,
			context.env.R2_BUCKET,
			context.env,
			scope,
		);
		if (!row) return { code: null };
		return {
			manifest: mapGadgetRevision(revision).manifest,
			code: {
				revisionId: revision.id,
				revision: revision.revision,
				filesSha256: row.filesSha256 ?? (await osGadgetCodeSha256(row.files)),
				files: AppRuntimeFilesSchema.parse(JSON.parse(row.files)),
				codeLength: row.codeLength,
				createdAt: row.createdAt,
			},
		};
	},
);
