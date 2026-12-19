import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { type OsBlueprintOutputRequirement } from "@tedix/api-contract/schemas/os-blueprint-requirements";
import {
	OsBlueprintDefinitionSchema,
	parseStoredOsBlueprintDefinition,
} from "@tedix/api-contract/schemas/os-blueprint-definition";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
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
	getOsGadgetRevision,
} from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { listOsGadgets } from "@tedix/db/queries/os-workspaces/gadgets";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { captureWorkspacePortableAssets } from "../../services/os-blueprint-portable-assets";
import { parseDerivedAccessEnvelope } from "../../services/os-derived-resource-access";
import { boundOutputEditor } from "../../services/os-output-editor-binding";
import type { OutputEditorKind } from "../../services/os-output-editor-manifest";
import { getOsOutputWithCurrentRevision } from "../../services/workspace-output-revisions";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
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
				"Workspace exceeds the blueprint limit of 100 apps or 25 resource slots",
			);
		const gadgets = await Promise.all(
			apps.map(async (app) => {
				const revision = app.currentRevisionId
					? await getOsGadgetRevision(db, {
							organizationId,
							revisionId: app.currentRevisionId,
						})
					: undefined;
				if (!revision || revision.gadgetId !== app.id)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						`Commit a revision of ${app.name} before saving a blueprint`,
					);
				const manifest = parseBlueprintSource(
					revision.manifest,
					OsGadgetManifestSchema,
					`App ${app.name} has invalid saved settings. Repair and commit its revision before saving a blueprint.`,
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
						`App ${app.name} has invalid saved source files. Repair and commit its revision before saving a blueprint.`,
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
					`Resource slot ${resource.slot} has invalid saved permissions. Update the slot before saving a blueprint.`,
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
				const output = editorOutputs.get(grant.slot);
				if (!output)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						`Resource slot ${grant.slot} needs a resource shape before saving`,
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
				"Workspace exceeds the blueprint limit of 50 declared outputs",
			);
		const carried = await captureWorkspacePortableAssets(context.db, {
			organizationId,
			skillIds,
			inheritedSteward: inherited?.steward,
		});
		const carriedSlugs = new Set(carried.skills.map((skill) => skill.slug));
		const definition = OsBlueprintDefinitionSchema.parse({
			gadgets,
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
				"A blueprint with this name already exists",
			);
		}
	});

/** Seeded rows share one D1 row with the apps' source files. */
const SEED_MAX_BYTES = 512 * 1024;

/**
 * A declared sheet that is live in this workspace takes its current columns,
 * so the new workspace opens with the same header. Its rows are copied only
 * when the caller names the slot: rows are the workspace's own data, and a
 * blueprint can travel to other organizations. A sheet built from connected
 * or private sources is never seeded.
 */
async function carrySheetShapes(
	context: BaseContext,
	params: {
		organizationId: string;
		workspaceId: string;
		outputs: OsBlueprintOutputRequirement[];
		resources: {
			slot: string | null;
			providerId: string;
			resourceType: string;
			providerResourceId: string;
		}[];
		seedSlots: Set<string>;
	},
): Promise<OsBlueprintOutputRequirement[]> {
	const live = new Map<string, string>();
	for (const resource of params.resources)
		if (
			resource.slot &&
			resource.providerId === "tedix" &&
			resource.resourceType === "output"
		)
			live.set(resource.slot, resource.providerResourceId);
	const declared = params.outputs.map((output, index) => ({
		output,
		slot: output.slot ?? `output_${index + 1}`,
	}));
	for (const slot of params.seedSlots)
		if (
			!declared.some(
				(entry) =>
					entry.slot === slot &&
					entry.output.kind === "sheet" &&
					live.has(slot),
			)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Slot ${slot} is not a sheet this blueprint declares`,
			);
	const db = queryDb(context);
	let seedBytes = 0;
	const carried = await Promise.all(
		declared.map(async ({ output, slot }) => {
			const { rows: _inheritedRows, ...shape } = output;
			const outputId = output.kind === "sheet" ? live.get(slot) : undefined;
			if (!outputId) return shape;
			const seed = params.seedSlots.has(slot);
			const current = await getOsOutputWithCurrentRevision(db, {
				organizationId: params.organizationId,
				workspaceId: params.workspaceId,
				outputId,
			});
			const content = current
				? parseSheetProjection(current.revision.content)
				: null;
			if (
				!current ||
				current.output.workspaceId !== params.workspaceId ||
				current.output.status !== "active" ||
				!content
			) {
				if (seed)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						`Sheet ${output.title} is unavailable to seed`,
					);
				return shape;
			}
			// An untouched sheet has one placeholder column, which a new sheet
			// gets anyway.
			const blank =
				content.rows.length === 0 &&
				content.columns.length === 1 &&
				content.columns[0] === "A";
			if (!seed) return blank ? shape : { ...shape, columns: content.columns };
			const envelope = parseDerivedAccessEnvelope(
				current.revision.accessEnvelope,
			);
			if (!envelope || envelope.sources.length > 0)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Sheet ${output.title} is built from connected or private sources; its rows cannot be seeded`,
				);
			const rows = [...content.rows];
			while (
				rows.length > 0 &&
				rows.at(-1)!.every((cell) => cell === null || cell === "")
			)
				rows.pop();
			seedBytes += JSON.stringify(rows).length;
			return { ...shape, columns: content.columns, rows };
		}),
	);
	if (seedBytes > SEED_MAX_BYTES)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Seeded sheet rows exceed the blueprint limit of 512 KB",
		);
	return carried;
}

function parseBlueprintSource<T>(
	body: string,
	schema: { parse(value: unknown): T },
	message: string,
): T {
	try {
		return schema.parse(JSON.parse(body));
	} catch {
		throw createError(ErrorCodes.BAD_REQUEST, message);
	}
}

function parseSheetProjection(body: string) {
	try {
		const parsed = OsOutputContentSchema.safeParse(JSON.parse(body));
		return parsed.success && parsed.data.kind === "sheet" ? parsed.data : null;
	} catch {
		return null;
	}
}
