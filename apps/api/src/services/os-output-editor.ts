import {
	findWorkspaceOutputResource,
	installWorkspaceApp,
} from "./workspace-resource-storage";
import { AppRuntimeConfigSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import { appRuntimeCodeLength } from "@tedix/api-contract/utils/app-runtime";
import {
	createOsGadgetRevision,
	getOsGadgetRevision,
} from "@tedix/db/queries/os-workspaces/gadget-revisions";
import {
	getOsGadget,
	restoreOsGadget,
	updateOsGadget,
} from "@tedix/db/queries/os-workspaces/gadgets";
import {
	findWorkspaceOutputEditor,
	hasPublishedWorkspaceAppTemplateRevision,
	publishWorkspaceAppTemplate,
} from "@tedix/db/queries/os-workspaces/install-app";
import { findOsBlueprintIdByName } from "@tedix/db/queries/os-workspaces/blueprints";
import type { OsGadgetRow } from "@tedix/db/schema/os-gadgets";
import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import type {
	OsOutputRevisionRow,
	OsOutputRow,
} from "@tedix/db/tenant-store/outputs-schema";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { readOutputRevisionRow } from "./workspace-output-storage-reads";
import {
	authorizeDerivedOutputSources,
	parseDerivedAccessEnvelope,
} from "./os-derived-resource-access";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { mapGadget, mapGadgetRevision } from "../rpc/routers/workspace-mappers";
import {
	queryDb,
	resolveCreator,
} from "../rpc/routers/workspace-request-context";
import {
	requireOutput,
	requireWorkspace,
} from "../rpc/routers/workspace-guards";
import {
	bindInstalledOutputEditor,
	boundOutputEditor,
	linkedGadgetId,
	outputEditorGadgetId,
} from "./os-output-editor-binding";
import {
	buildVersionedEditorBlueprint,
	editorIdentity,
	editorManifestVersion,
	EDITORS,
	isOutputEditorKind,
	type OutputEditorKind,
} from "./os-output-editor-manifest";

export type EditorInput = {
	workspaceId: string;
	outputId: string;
	kind: OutputEditorKind;
	upgradeFromRevisionId?: string;
};

/**
 * Rows this request already authorized and wrote: the visible workspace, the
 * output and revision it just created there, and the output's resource as
 * read by the caller (undefined when none exists).
 */
export type CreatedOutputRows = {
	workspace: OsWorkspaceRow;
	output: OsOutputRow;
	revision: Pick<OsOutputRevisionRow, "id" | "accessEnvelope">;
};

type KnownEditorRows = CreatedOutputRows & {
	resource: Awaited<ReturnType<typeof findWorkspaceOutputResource>>;
};

/**
 * Install (or reuse) the reusable editor gadget for one workspace output and
 * point the output's resource at it. The gadget renders the typed Output; no
 * second copy of the body is stored. A creating request passes the rows it
 * holds so the editor does not read its own write back through the index.
 */
export async function installOutputEditor(
	input: EditorInput,
	context: BaseContext,
	known?: KnownEditorRows,
) {
	const [workspace, output] = known
		? [known.workspace, known.output]
		: await Promise.all([
				requireWorkspace(context, input.workspaceId),
				requireOutput(context, input.outputId),
			]);
	if (
		workspace.id !== input.workspaceId ||
		output.id !== input.outputId ||
		output.workspaceId !== workspace.id ||
		output.kind !== input.kind ||
		output.status !== "active" ||
		!output.currentRevisionId ||
		(known && known.revision.id !== output.currentRevisionId)
	)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"Active workspace output not found",
		);
	const db = queryDb(context);
	const [revision, resource] = known
		? [known.revision, known.resource]
		: await Promise.all([
				readOutputRevisionRow(db, {
					organizationId: workspace.organizationId,
					revisionId: output.currentRevisionId,
				}),
				findWorkspaceOutputResource(db, {
					organizationId: workspace.organizationId,
					workspaceId: workspace.id,
					outputId: output.id,
				}),
			]);
	const envelope = revision
		? parseDerivedAccessEnvelope(revision.accessEnvelope)
		: null;
	if (
		!envelope ||
		!(await authorizeDerivedOutputSources(context, {
			organizationId: workspace.organizationId,
			accessEnvelope: envelope,
		}))
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Output source access is unavailable",
		);
	const editor = EDITORS[input.kind];
	const identity = (key: string) =>
		editorIdentity(workspace.organizationId, input.kind, key);
	if (resource && (resource.status !== "active" || !resource.slot))
		throw createError(
			ErrorCodes.CONFLICT,
			"The output resource needs an active slot before attaching an editor",
		);
	const slot =
		resource?.slot ?? `${editor.slot}_${output.id.replaceAll("-", "")}`;
	const finish = async (gadget: OsGadgetRow) => {
		await bindInstalledOutputEditor(
			db,
			gadget,
			resource && {
				organizationId: workspace.organizationId,
				workspaceId: workspace.id,
				resourceId: resource.id,
				outputId: output.id,
				expectedSlot: slot,
				kind: input.kind,
			},
		);
		return { gadget: mapGadget(gadget) };
	};
	const [blueprintId, blueprintRevisionId, stableGadgetId] = await Promise.all([
		identity("template"),
		identity(
			editor.version === 1
				? "template-revision"
				: `template-revision:${editor.version}`,
		),
		outputEditorGadgetId({
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
			outputId: output.id,
			kind: input.kind,
		}),
	]);
	const [stableEditor, legacyEditor, templatePublished] = await Promise.all([
		getOsGadget(db, {
			organizationId: workspace.organizationId,
			gadgetId: stableGadgetId,
		}),
		resource?.slot
			? findWorkspaceOutputEditor(db, {
					organizationId: workspace.organizationId,
					workspaceId: workspace.id,
					blueprintId,
					slot,
				})
			: undefined,
		hasPublishedWorkspaceAppTemplateRevision(db, {
			organizationId: workspace.organizationId,
			blueprintId,
			revisionId: blueprintRevisionId,
		}),
	]);
	const existing = stableEditor ?? legacyEditor;
	if (existing?.status === "archived")
		throw createError(ErrorCodes.CONFLICT, "The editor app is archived");
	const previous = existing?.currentRevisionId
		? await getOsGadgetRevision(db, {
				organizationId: workspace.organizationId,
				revisionId: existing.currentRevisionId,
			})
		: undefined;
	const existingConfig = previous
		? AppRuntimeConfigSchema.safeParse(
				mapGadgetRevision(previous).manifest.config,
			)
		: undefined;
	if (
		existing &&
		(!existingConfig?.success || existingConfig.data.settings?.slot !== slot)
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"The editor now uses a different file binding. Restore its binding or create a separate editor.",
		);
	if (existing && !input.upgradeFromRevisionId) {
		// An editor behind the current blueprint version upgrades here, on
		// the open path, instead of a mounted page asking for it: every new
		// client version is delivered the same way.
		const installed = existingConfig?.success
			? editorManifestVersion(existingConfig.data.settings)
			: 1;
		if (installed >= editor.version) return finish(existing);
		input = { ...input, upgradeFromRevisionId: existing.currentRevisionId! };
	}
	if (!existing && input.upgradeFromRevisionId)
		throw createError(ErrorCodes.CONFLICT, "The editor app no longer exists");
	const gadgetId = existing?.id ?? stableGadgetId;
	const revisionId = await identity(
		existing
			? `upgrade:${gadgetId}:${input.upgradeFromRevisionId}:${editor.version}`
			: `revision:${gadgetId}`,
	);
	if (existing && existing.currentRevisionId !== input.upgradeFromRevisionId) {
		if (existing.currentRevisionId === revisionId) return finish(existing);
		throw createError(
			ErrorCodes.CONFLICT,
			"The editor changed. Reload before upgrading it.",
		);
	}
	if (existing?.sourceBlueprintRevisionId === blueprintRevisionId)
		return finish(existing);
	const creator = resolveCreator(context);
	const now = new Date().toISOString();
	const base = {
		organizationId: workspace.organizationId,
		createdByKind: creator.kind,
		createdById: creator.id,
		createdAt: now,
	};
	const definition = buildVersionedEditorBlueprint(input.kind, slot);
	const declared = definition.gadgets[0]!;
	const files = declared.files!;
	// A plain name unless someone in the organization already uses it.
	const templateName = async () => {
		const plain = `${editor.label} editor`;
		const holder = await findOsBlueprintIdByName(db, {
			organizationId: workspace.organizationId,
			name: plain,
		});
		return holder === null || holder === blueprintId
			? plain
			: `${plain} (${blueprintId.slice(0, 8)})`;
	};
	const publication = templatePublished
		? undefined
		: {
				templateVersion: editor.version,
				blueprint: {
					...base,
					id: blueprintId,
					name: await templateName(),
					description: `Reusable ${editor.label} editor. The template contains code and settings, without document content.`,
					status: "published" as const,
					visibility: "org" as const,
					currentRevisionId: blueprintRevisionId,
					updatedAt: now,
				},
				blueprintRevision: {
					...base,
					id: blueprintRevisionId,
					blueprintId,
					definition: JSON.stringify(buildVersionedEditorBlueprint(input.kind)),
					publishedAt: now,
				},
			};
	let inserted: OsGadgetRow | undefined;
	if (existing) {
		if (!previous)
			throw createError(
				ErrorCodes.CONFLICT,
				"The editor revision is unavailable",
			);
		if (publication) await publishWorkspaceAppTemplate(db, publication);
		const upgraded = await createOsGadgetRevision(db, {
			...base,
			id: revisionId,
			gadgetId,
			manifest: JSON.stringify(declared.manifest),
			note: "Updated to the current editor.",
			sourceBlueprintRevisionId: blueprintRevisionId,
			expectedRevision: previous.revision,
			code: {
				files: JSON.stringify(files),
				codeLength: appRuntimeCodeLength(files),
			},
		});
		if (!upgraded.ok)
			throw createError(
				ErrorCodes.CONFLICT,
				"The editor changed. Reload before upgrading it.",
			);
	} else {
		const app = {
			gadget: {
				...base,
				id: gadgetId,
				workspaceId: workspace.id,
				name: `${editor.label} · ${output.title.slice(0, 140)} (${output.id.slice(0, 8)})`,
				description: `Edit this workspace ${input.kind}`,
				status: "active",
				currentRevisionId: revisionId,
				sourceBlueprintRevisionId: blueprintRevisionId,
				updatedAt: now,
			},
			revision: {
				...base,
				id: revisionId,
				gadgetId,
				revision: 1,
				manifest: JSON.stringify(declared.manifest),
				note: "First version.",
			},
			code: {
				organizationId: workspace.organizationId,
				revisionId,
				gadgetId,
				files: JSON.stringify(files),
				codeLength: appRuntimeCodeLength(files),
				createdAt: now,
			},
			...(!resource
				? {
						resource: {
							...base,
							id: await identity(`resource:${workspace.id}:${output.id}`),
							workspaceId: workspace.id,
							slot,
							providerId: "tedix",
							connectionScope: "tenant" as const,
							resourceType: "output",
							providerResourceId: output.id,
							name: output.title,
							metadata: JSON.stringify({ gadgetId, kind: input.kind }),
							updatedAt: now,
						},
					}
				: {}),
		} satisfies Parameters<typeof installWorkspaceApp>[1];
		inserted = await installWorkspaceApp(
			db,
			publication ? { ...app, ...publication } : app,
		);
	}
	const gadget =
		inserted ??
		(await getOsGadget(db, {
			organizationId: workspace.organizationId,
			gadgetId,
		}));
	if (!gadget)
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"Editor app installation failed",
		);
	return finish(gadget);
}

export type AttachOutputEditorResult =
	| { status: "attached"; gadgetId: string }
	| { status: "linked"; gadgetId: string }
	| { status: "skipped"; reason: "no_workspace" | "kind" | "inactive" }
	| { status: "failed"; reason: "install_failed" };

/**
 * Give a new or existing workspace output its editor gadget, unless its
 * resource already opens in an active gadget (a blueprint app, for example).
 * Creation must not fail because of this step, so errors are returned and
 * logged; the next call, or the backfill, retries the same idempotent install.
 */
export async function attachOutputEditor(
	context: BaseContext,
	output: {
		id: string;
		organizationId: string;
		workspaceId: string | null;
		kind: string;
		status?: string;
	},
	created?: CreatedOutputRows,
): Promise<AttachOutputEditorResult> {
	if (!output.workspaceId) return { status: "skipped", reason: "no_workspace" };
	if (!isOutputEditorKind(output.kind))
		return { status: "skipped", reason: "kind" };
	if (output.status && output.status !== "active")
		return { status: "skipped", reason: "inactive" };
	try {
		const db = queryDb(context);
		const resource = await findWorkspaceOutputResource(db, {
			organizationId: output.organizationId,
			workspaceId: output.workspaceId,
			outputId: output.id,
		});
		const linkedId = resource?.metadata
			? linkedGadgetId(resource.metadata)
			: null;
		if (resource?.status === "active" && linkedId) {
			const linked = await getOsGadget(db, {
				organizationId: output.organizationId,
				gadgetId: linkedId,
			});
			if (linked?.status === "active")
				return { status: "linked", gadgetId: linked.id };
		}
		const { gadget } = await installOutputEditor(
			{
				workspaceId: output.workspaceId,
				outputId: output.id,
				kind: output.kind,
			},
			context,
			created && { ...created, resource },
		);
		return { status: "attached", gadgetId: gadget.id };
	} catch (error) {
		console.warn(
			JSON.stringify({
				event: "output_editor_attach_failed",
				organizationId: output.organizationId,
				outputId: output.id,
				exception: safeExceptionTopology(error),
			}),
		);
		return { status: "failed", reason: "install_failed" };
	}
}

/**
 * After a file moved: its editor in the new workspace opens it, and the one it
 * left is archived, because an editor without its file lists as an app of its
 * own. Moving back restores that editor. The move itself already happened, so
 * a failure here is logged and never reported as a failed move.
 */
export async function moveOutputEditor(
	context: BaseContext,
	output: Parameters<typeof attachOutputEditor>[1],
	previousWorkspaceId: string | null,
): Promise<void> {
	try {
		await setOutputEditorArchived(context, output, false);
	} catch (error) {
		logMovedEditorFailure(output, "restore", error);
	}
	await attachOutputEditor(context, output);
	try {
		await setOutputEditorArchived(
			context,
			{ ...output, workspaceId: previousWorkspaceId },
			true,
			"file_editor",
		);
	} catch (error) {
		logMovedEditorFailure(output, "archive", error);
	}
}

function logMovedEditorFailure(
	output: { id: string; organizationId: string },
	step: "restore" | "archive",
	error: unknown,
) {
	console.warn(
		JSON.stringify({
			event: "output_editor_move_failed",
			organizationId: output.organizationId,
			outputId: output.id,
			step,
			exception: safeExceptionTopology(error),
		}),
	);
}

/**
 * A file and the editor app that opens it leave and return together:
 * archiving the file archives its linked editor, so Files never shows an
 * editor whose file is gone; restoring the file restores that editor.
 */
export async function setOutputEditorArchived(
	context: BaseContext,
	output: { id: string; organizationId: string; workspaceId: string | null },
	archived: boolean,
	/** "file_editor" leaves an app alone that someone linked to the file. */
	only?: "file_editor",
): Promise<void> {
	if (!output.workspaceId) return;
	const db = queryDb(context);
	const resource = await findWorkspaceOutputResource(db, {
		organizationId: output.organizationId,
		workspaceId: output.workspaceId,
		outputId: output.id,
	});
	const gadgetId =
		resource?.status === "active" && resource.metadata
			? linkedGadgetId(resource.metadata)
			: null;
	if (!gadgetId) return;
	if (only && !(resource && (await boundOutputEditor(resource)))) return;
	const gadget = await getOsGadget(db, {
		organizationId: output.organizationId,
		gadgetId,
	});
	if (!gadget || gadget.workspaceId !== output.workspaceId) return;
	const scope = { organizationId: output.organizationId, gadgetId };
	if (archived && gadget.status === "active")
		await updateOsGadget(db, scope, { status: "archived" });
	else if (!archived && gadget.status === "archived")
		await restoreOsGadget(db, scope);
}
