import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { validateAppSource } from "../../services/os-app-validation";
import { appDraftCatchUpHooks } from "../../services/os-app-draft-lifecycle";
import {
	createOsGadgetRevision,
	listOsGadgetRevisions,
} from "@tedix/db/queries/os-workspaces/gadget-revisions";
import {
	createOsGadget,
	getOsGadget,
	restoreOsGadget,
	updateOsGadget,
} from "@tedix/db/queries/os-workspaces/gadgets";
import { catchUpOsAppDrafts } from "@tedix/db/queries/os-workspaces/collaboration-catch-up";
import {
	appRuntimeCodeLength,
	isAppRuntimeManifest,
} from "@tedix/api-contract/utils/app-runtime";
import { mapGadget, mapGadgetRevision } from "./workspace-mappers";
import { queryDb, resolveCreator } from "./workspace-request-context";
import { rethrowNameConflict, revisionConflict } from "./workspace-errors";
import { requireGadget, requireWorkspace } from "./workspace-guards";
import { assertRowDependentsClear } from "../row-dependents";
import { createError, ErrorCodes } from "../orpc";
import { authorOs } from "./os-workspace-gadgets";

export const gadgetsCreate = authorOs.gadgets.create.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const creator = resolveCreator(context);
		const now = new Date().toISOString();
		try {
			const row = await createOsGadget(queryDb(context), {
				id: crypto.randomUUID(),
				organizationId: workspace.organizationId,
				workspaceId: workspace.id,
				name: input.name,
				description: input.description ?? null,
				status: "active",
				currentRevisionId: null,
				createdByKind: creator.kind,
				createdById: creator.id,
				createdAt: now,
				updatedAt: now,
			});
			return { gadget: mapGadget(row) };
		} catch (error) {
			rethrowNameConflict(
				error,
				"An app with this name already exists in the workspace",
			);
		}
	},
);

export const gadgetsRevise = authorOs.gadgets.revise.handler(
	async ({ input, context }) => {
		const gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		const creator = resolveCreator(context);
		const db = queryDb(context);
		const revisionId = crypto.randomUUID();
		// A runtime app is its code: the files and the manifest land together or
		// not at all, and no other kind of app may smuggle code in.
		const runtimeApp = isAppRuntimeManifest(input.manifest);
		if (runtimeApp && !input.files)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"A runtime app revision needs its files (server.js and client.js)",
			);
		if (!runtimeApp && input.files)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a tedix:runtime/v1 app carries source files",
			);
		if (runtimeApp && input.files)
			await validateAppSource(
				context.env,
				input.files,
				input.manifest.config?.compatibilityDate,
			);
		const result = await createOsGadgetRevision(db, {
			id: revisionId,
			organizationId: gadget.organizationId,
			gadgetId: gadget.id,
			manifest: JSON.stringify(input.manifest),
			sourceArtifactRef: input.sourceArtifactRef ?? null,
			note:
				input.note ??
				(gadget.currentRevisionId
					? "Code or settings saved directly."
					: "First version."),
			createdByKind: creator.kind,
			createdById: creator.id,
			expectedRevision: input.expectedRevision,
			code: input.files
				? {
						files: JSON.stringify(input.files),
						codeLength: appRuntimeCodeLength(input.files),
					}
				: undefined,
		});
		if (!result.ok) {
			if (result.reason === "gadget_not_found") {
				throw createError(ErrorCodes.NOT_FOUND, "OS app not found");
			}
			const [latest] = await listOsGadgetRevisions(
				db,
				{ organizationId: gadget.organizationId, gadgetId: gadget.id },
				{ limit: 1 },
			);
			throw revisionConflict(
				"Gadget",
				input.expectedRevision ?? 0,
				latest?.revision ?? null,
			);
		}
		if (runtimeApp) {
			try {
				await catchUpOsAppDrafts(
					db,
					{
						organizationId: gadget.organizationId,
						workspaceId: gadget.workspaceId,
						gadgetId: gadget.id,
					},
					appDraftCatchUpHooks(context.env),
				);
			} catch (error) {
				console.warn("Could not catch up app drafts after saving a revision", {
					gadgetId: gadget.id,
					revisionId,
					exception: safeExceptionTopology(error),
				});
			}
		}
		const advanced = await getOsGadget(db, {
			organizationId: gadget.organizationId,
			gadgetId: gadget.id,
		});
		return {
			gadget: mapGadget(advanced ?? gadget),
			revision: mapGadgetRevision(result.revision),
		};
	},
);

export const gadgetsArchive = authorOs.gadgets.archive.handler(
	async ({ input, context }) => {
		const gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		await assertRowDependentsClear(
			context,
			{
				kind: "gadget",
				workspaceId: gadget.workspaceId,
				id: gadget.id,
				orgId: gadget.organizationId,
				noun: "app",
				action: "archived",
			},
			input.acknowledgeDependents,
			queryDb(context),
		);
		const row = await updateOsGadget(
			queryDb(context),
			{ organizationId: gadget.organizationId, gadgetId: gadget.id },
			{ status: "archived" },
		);
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS app not found");
		}
		return { gadget: mapGadget(row) };
	},
);

export const gadgetsRestore = authorOs.gadgets.restore.handler(
	async ({ input, context }) => {
		const gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		const row = await restoreOsGadget(queryDb(context), {
			organizationId: gadget.organizationId,
			gadgetId: gadget.id,
		});
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS app not found");
		}
		return { gadget: mapGadget(row) };
	},
);

export const gadgetsRename = authorOs.gadgets.rename.handler(
	async ({ input, context }) => {
		const gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		try {
			const row = await updateOsGadget(
				queryDb(context),
				{ organizationId: gadget.organizationId, gadgetId: gadget.id },
				{ name: input.name },
			);
			if (!row) {
				throw createError(ErrorCodes.NOT_FOUND, "OS app not found");
			}
			return { gadget: mapGadget(row) };
		} catch (error) {
			rethrowNameConflict(
				error,
				"An app with this name already exists in the workspace",
			);
		}
	},
);
