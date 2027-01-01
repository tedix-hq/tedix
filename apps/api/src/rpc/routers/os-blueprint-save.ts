import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	OsBlueprintDefinitionSchema,
	parseStoredOsBlueprintDefinition,
} from "@tedix/api-contract/schemas/os-blueprint-definition";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { AppRuntimeFilesSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import { OsBlueprintResourceRequirementSchema } from "@tedix/api-contract/schemas/os-workspace-resources";
import {
	isWorkspaceLinkResource,
	isWorkspaceSkillResource,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import { isAppRuntimeManifest } from "@tedix/api-contract/utils/app-runtime";
import {
	getOsBlueprintRevision,
	importOsBlueprint,
} from "@tedix/db/queries/os-workspaces/blueprints";
import {
	getOsGadgetCode,
	listOsGadgetRevisionsByIds,
} from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { listOsGadgets } from "@tedix/db/queries/os-workspaces/gadgets";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { captureWorkspacePortableAssets } from "../../services/os-blueprint-portable-assets";
import { boundOutputEditor } from "../../services/os-output-editor-binding";
import type { OutputEditorKind } from "../../services/os-output-editor-manifest";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import {
	carrySheetShapes,
	parseBlueprintSource,
} from "./os-blueprint-save-source";
import { mapBlueprint, mapBlueprintRevision } from "./workspace-mappers";
import { queryDb, resolveCreator } from "./workspace-request-context";
import { requireWorkspace } from "./workspace-guards";
import { rethrowNameConflict } from "./workspace-errors";

const os = implement(osWorkspacesContract).$context<BaseContext>();

export const saveWorkspaceBlueprint = os
	.use(withAuth)
	.use(osAudit(OS_WORKSPACES_AUDIT))
	.use(AUTHZ.osAuthor)
	.blueprints.saveWorkspace.handler(async ({ context, input }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const db = queryDb(context);
		const organizationId = workspace.organizationId;
		// Each document, sheet and presentation has its own editor gadget and
		// output binding. They belong to the workspace's files, not the
		// template, so they neither count toward the limits nor get copied.
		// When a saved app reads one of those slots, the slot is saved as a
		// declared output so the new workspace gets an empty one of its own.
		const READ_LIMIT = 500;
		const [allApps, allResources, source] = await Promise.all([
			listOsGadgets(db, organizationId, {
				workspaceId: workspace.id,
				status: "active",
				limit: READ_LIMIT,
			}),
			listOsWorkspaceResources(db, {
				organizationId,
				workspaceId: workspace.id,
				status: "active",
				limit: READ_LIMIT,
			}),
			workspace.sourceBlueprintRevisionId
				? getOsBlueprintRevision(db, {
						organizationId,
						revisionId: workspace.sourceBlueprintRevisionId,
					})
				: undefined,
		]);
		const editors = new Set<string>();
		const editorOutputs = new Map<
			string,
			{ kind: OutputEditorKind; title: string }
		>();
		const resources = [];
		const skillIds: string[] = [];
		for (const resource of allResources) {
			// Skill, tedi and connection links are not resource slots. A linked
			// skill travels as source; its tedi becomes the steward.
			if (isWorkspaceLinkResource(resource)) {
				if (isWorkspaceSkillResource(resource))
					skillIds.push(resource.providerResourceId);
				continue;
			}
			const editor = await boundOutputEditor(resource);
			if (!editor) {
				resources.push(resource);
				continue;
			}
			editors.add(editor.gadgetId);
			if (resource.slot)
				editorOutputs.set(resource.slot, {
					kind: editor.kind,
					title: resource.name.slice(0, 200) || editor.kind,
				});
		}
		const apps = allApps.filter((app) => !editors.has(app.id));
		if (
			allApps.length >= READ_LIMIT ||
			allResources.length >= READ_LIMIT ||
			apps.length > 100 ||
			resources.length > 25
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Workspace exceeds the template limit of 100 apps or 25 resource slots",
			);
		const revisions = await listOsGadgetRevisionsByIds(db, {
			organizationId,
			revisionIds: apps.flatMap(({ currentRevisionId }) =>
				currentRevisionId ? [currentRevisionId] : [],
			),
		});
		const gadgets = await Promise.all(
			apps.map(async (app) => {
				const revision = revisions.get(app.currentRevisionId ?? "");
				if (!revision || revision.gadgetId !== app.id)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						`Commit a revision of ${app.name} before saving a template`,
					);
				const manifest = parseBlueprintSource(
					revision.manifest,
					OsGadgetManifestSchema,
					`App ${app.name} has invalid saved settings. Repair and commit its revision before saving a template.`,
				);
				if (!isAppRuntimeManifest(manifest))
					return { name: app.name, manifest };
				const code = await getOsGadgetCode(db, {
					organizationId,
					revisionId: revision.id,
				});
				if (!code || code.gadgetId !== app.id)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						`Runtime app ${app.name} has no source files at its current revision`,
					);
				return {
					name: app.name,
					manifest,
					files: parseBlueprintSource(
						code.files,
						AppRuntimeFilesSchema,
						`App ${app.name} has invalid saved source files. Repair and commit its revision before saving a template.`,
					),
				};
			}),
		);
		const inherited = source
			? parseStoredOsBlueprintDefinition(source.definition).requirements
			: null;
		const slots = new Map(
			(inherited?.resources ?? []).map((slot) => [slot.slot, slot]),
		);
		const outputSlots = new Set(
			(inherited?.outputs ?? []).map(
				(output, index) => output.slot ?? `output_${index + 1}`,
			),
		);
		for (const resource of resources) {
			if (!resource.slot || outputSlots.has(resource.slot)) continue;
			// Keep the shape only: no selected account, resource id, metadata or source name.
			slots.set(resource.slot, {
				slot: resource.slot,
				providerId: resource.providerId,
				tokenScope: resource.connectionScope,
				scopes: parseBlueprintSource(
					resource.requiredScopes ?? "[]",
					OsBlueprintResourceRequirementSchema.shape.scopes,
					`Resource slot ${resource.slot} has invalid saved permissions. Update the slot before saving a template.`,
				),
				resourceType: resource.resourceType,
				label: resource.slot,
			});
		}
		const outputs = [...(inherited?.outputs ?? [])];
		const titles = new Set(outputs.map((output) => output.title));
		for (const app of gadgets)
			for (const grant of app.manifest.resourceGrants ?? []) {
				if (slots.has(grant.slot) || outputSlots.has(grant.slot)) continue;
				// Goals belong to the organization, so nothing is bound to the slot.
				if (grant.operations.every((operation) => operation === "goals.read"))
					continue;
				const output = editorOutputs.get(grant.slot);
				if (!output)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						`${app.name} has nothing connected for “${grant.slot}”. Open the app, connect it under Connections, then save the template again.`,
					);
				let title = output.title;
				for (let n = 2; titles.has(title); n++)
					title = `${output.title.slice(0, 190)} ${n}`;
				titles.add(title);
				outputSlots.add(grant.slot);
				outputs.push({
					gadget: app.name,
					kind: output.kind,
					title,
					slot: grant.slot,
				});
			}
		if (outputs.length > 50)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Workspace exceeds the template limit of 50 declared outputs",
			);
		const carried = await captureWorkspacePortableAssets(context.db, {
			organizationId,
			skillIds,
			inheritedSteward: inherited?.steward,
		});
		const carriedSlugs = new Set(carried.skills.map((skill) => skill.slug));
		const definition = OsBlueprintDefinitionSchema.parse({
			gadgets,
			starterContent: input.starterContent,
			// Absent, not empty, when there are none.
			...(carried.skills.length ? { skills: carried.skills } : {}),
			requirements: {
				version: 1,
				...inherited,
				// A skill carried as source replaces its organization-local pin.
				skills: (inherited?.skills ?? []).filter(
					(skill) => !carriedSlugs.has(skill.slug),
				),
				resources: [...slots.values()],
				outputs: await carrySheetShapes(context, {
					organizationId,
					workspaceId: workspace.id,
					outputs,
					resources: allResources,
					seedSlots: new Set(input.seedSheetSlots ?? []),
				}),
				...(carried.steward ? { steward: carried.steward } : {}),
			},
		});
		const creator = resolveCreator(context);
		const now = new Date().toISOString();
		const id = crypto.randomUUID(),
			revisionId = crypto.randomUUID();
		const accountability = {
			organizationId,
			createdByKind: creator.kind,
			createdById: creator.id,
			createdAt: now,
		};
		try {
			const saved = await importOsBlueprint(db, {
				blueprint: {
					...accountability,
					id,
					name: input.name,
					description: input.description ?? null,
					status: "draft",
					visibility: "org",
					currentRevisionId: revisionId,
					updatedAt: now,
				},
				revision: {
					...accountability,
					id: revisionId,
					blueprintId: id,
					revision: 1,
					definition: JSON.stringify(definition),
				},
			});
			return {
				blueprint: mapBlueprint(saved.blueprint),
				revision: mapBlueprintRevision(saved.revision),
			};
		} catch (error) {
			return rethrowNameConflict(
				error,
				"A template with this name already exists",
			);
		}
	});
