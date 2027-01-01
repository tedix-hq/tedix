/** Local fixture handlers: Blueprint procedures. */

import type { OsBlueprintWithVisibility as OsBlueprint } from "@tedix/api-contract/schemas/os-blueprint-gallery";
import type {
	OsBlueprintDefinition,
	OsBlueprintPreflight,
} from "@tedix/api-contract/schemas/os-blueprint-definition";
import type { OsBlueprintExport } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import type { OsBlueprintRevision } from "@tedix/api-contract/schemas/os-blueprints";
import type {
	OsGadget,
	OsGadgetRevision,
} from "@tedix/api-contract/schemas/os-gadgets";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import {
	appStarterSlots,
	freeSlot,
	isLinkedArea,
	isSheetLink,
	remapManifestSlots,
	starterPrivateOutputSlots,
	withProjectSlot,
} from "@tedix/api-contract/utils/os-app-starter-slots";
import type { AddWorkspaceAppTemplateInputSchema } from "@tedix/api-contract/schemas/workspace-chat-action";
import {
	gallerySheetInputs,
	singleAppStarter,
} from "@tedix/api-contract/utils/os-app-starter";
import { starterSampleSheet } from "@tedix/api-contract/utils/os-app-starter-columns";
import type { instantiateGalleryBlueprintInput } from "@tedix/api-contract/schemas/os-blueprint-installation";
import type { instantiateBlueprintOutput } from "@tedix/api-contract/schemas/os-blueprint-installation";
import type {
	OsOutput,
	OsOutputRevision,
} from "@tedix/api-contract/schemas/os-output-content";
import type { z } from "zod";
import { outputHandlers } from "./outputs-handlers";
import { gadgetHandlers } from "./gadgets-handlers";
import { workspaceHandlers } from "./workspaces-handlers";
import {
	APP_RUNTIME_ENTRY,
	nextId,
	now,
	ORG_ID,
	revisionConflict,
	RpcError,
} from "./core";
import {
	findBlueprint,
	findWorkspace,
	latestRevision,
	localGalleryPage,
} from "./lookups";
import { state } from "./state";

export const blueprintHandlers: Record<
	string,
	(input: never, origin: string) => unknown
> = {
	"osWorkspaces/gadgets/addTemplate": (
		input: z.input<typeof AddWorkspaceAppTemplateInputSchema>,
		origin,
	) => {
		const {
			workspaceId,
			blueprintId,
			from = "gallery",
			sheets = {},
			areaResourceId,
			name,
		} = input;
		const blueprint = findBlueprint(blueprintId);
		if (from === "gallery") localGalleryPage(blueprintId);
		const definition = state.blueprintRevisions.find(
			(row) => row.id === blueprint.currentRevisionId,
		)?.definition;
		const starter =
			blueprint.status === "published" && definition
				? singleAppStarter(definition)
				: null;
		if (!starter)
			throw new RpcError(
				"UNPROCESSABLE_CONTENT",
				"This template does not add a single app",
			);
		const appName = name ?? starter.app.name;
		if (
			state.gadgets.some(
				(row) => row.workspaceId === workspaceId && row.name === appName,
			)
		)
			throw new RpcError(
				"CONFLICT",
				"An app with this name already exists in the workspace",
			);
		const slots = appStarterSlots(starter.app, starter.resources);
		const privateSlots = starterPrivateOutputSlots(starter.app.manifest);
		const resources = state.workspaceResources.filter(
			(row) => row.workspaceId === workspaceId,
		);
		const taken = new Set(
			resources.flatMap(({ slot }) => (slot ? [slot] : [])),
		);
		const area = resources.find(
			(row) => row.id === areaResourceId && isLinkedArea(row),
		);
		const project = slots.find(
			({ resourceType }) => resourceType === "project",
		);
		if (project && !area)
			throw new RpcError("BAD_REQUEST", "Choose a linked Work area");
		const slotMap = new Map<string, string>();
		const openSlots: { slot: string; label: string }[] = [];
		for (const { slot, label, resourceType } of slots) {
			let linked = resourceType === "project" ? area : undefined;
			let outputId = sheets[slot];
			if (privateSlots.includes(slot)) {
				if (outputId)
					throw new RpcError(
						"BAD_REQUEST",
						"This template creates its own sheet",
					);
				const { output } = outputHandlers["osWorkspaces/outputs/create"]!({
					workspaceId,
					kind: "sheet",
					title: label,
					content: { kind: "sheet", columns: [], rows: [] },
				} as never) as { output: OsOutput };
				outputId = output.id;
			}
			if (outputId && resourceType === "output")
				linked = resources.find(
					(row) => row.status === "active" && isSheetLink(row, outputId),
				);
			const assigned = linked?.slot ?? freeSlot(slot, taken);
			if (linked && !linked.slot) linked.slot = assigned;
			if (!linked && outputId && resourceType === "output") {
				const output = state.outputs.find(
					(row) =>
						row.id === outputId &&
						row.workspaceId === workspaceId &&
						row.kind === "sheet" &&
						row.status === "active",
				);
				if (!output)
					throw new RpcError(
						"BAD_REQUEST",
						"Choose an active sheet in this workspace",
					);
				workspaceHandlers["osWorkspaces/resources/create"]!({
					workspaceId,
					slot: assigned,
					selection: {
						providerId: "tedix",
						connectionScope: "tenant",
						resourceType: "output",
						providerResourceId: output.id,
						name: output.title,
						requiredScopes: [],
						metadata: {},
					},
				} as never);
			}
			if (!linked && !outputId) openSlots.push({ slot, label });
			taken.add(assigned);
			slotMap.set(slot, assigned);
		}
		const remapped = remapManifestSlots(starter.app.manifest, slotMap);
		const manifest =
			project && area
				? withProjectSlot(remapped, {
						slot: slotMap.get(project.slot)!,
						projectId: area.providerResourceId,
						baseUrl: origin,
					})
				: remapped;
		const { gadget } = gadgetHandlers["osWorkspaces/gadgets/create"]!({
			workspaceId,
			name: appName,
			description: starter.app.manifest.description ?? blueprint.description,
		} as never) as { gadget: OsGadget };
		const revised = gadgetHandlers["osWorkspaces/gadgets/revise"]!({
			workspaceId,
			gadgetId: gadget.id,
			manifest,
			files: starter.app.files,
			expectedRevision: 0,
		} as never) as { gadget: OsGadget; revision: OsGadgetRevision };
		const reads = state.starterReads[blueprint.id];
		if (reads) state.starterReads[revised.revision.id] = reads;
		return { ...revised, openSlots };
	},
	"osWorkspaces/blueprints/list": (
		input: { status?: OsBlueprint["status"] } | undefined,
	) => ({
		items: state.blueprints.filter(
			(row) =>
				row.organizationId === ORG_ID &&
				(input?.status === undefined || row.status === input.status),
		),
		truncated: false,
	}),
	"osWorkspaces/blueprints/gallery": (input: { limit: number }) => ({
		items: state.blueprints
			.filter(
				(row) => row.status === "published" && row.visibility === "catalog",
			)
			.slice(0, input.limit)
			.map((blueprint) => {
				const revision = latestRevision(
					state.blueprintRevisions.filter(
						(row) => row.blueprintId === blueprint.id,
					),
				);
				return {
					id: blueprint.id,
					name: blueprint.name,
					description: blueprint.description,
					gadgetCount: revision?.definition.gadgets.length ?? 0,
					previewApps: (revision?.definition.gadgets ?? [])
						.slice(0, 6)
						.map((gadget) => ({ name: gadget.name })),
					organizationName: "Tedix local",
					publishedAt: revision?.publishedAt ?? null,
					featured: state.featuredBlueprintIds.includes(blueprint.id),
				};
			}),
	}),
	"osWorkspaces/blueprints/galleryPage": (input: { blueprintId: string }) => ({
		blueprint: localGalleryPage(input.blueprintId),
	}),
	"osWorkspaces/blueprints/appStarters": (input: { after?: string }) => {
		const page = state.blueprints
			.filter(
				(row) =>
					row.status === "published" &&
					(row.organizationId === ORG_ID || row.visibility === "catalog") &&
					(!input.after || row.id > input.after),
			)
			.flatMap((row) => {
				const revision = state.blueprintRevisions.find(
					({ id }) => id === row.currentRevisionId,
				);
				return revision?.definition.gadgets.length === 1
					? [{ row, revision }]
					: [];
			})
			.sort((a, b) => a.row.id.localeCompare(b.row.id))
			.slice(0, 51);
		return {
			items: page.slice(0, 50).flatMap(({ row, revision }) => {
				const starter = singleAppStarter(revision.definition);
				if (!starter) return [];
				const own = row.organizationId === ORG_ID;
				return [
					{
						id: row.id,
						name: row.name,
						appName: starter.app.name,
						description: starter.app.manifest.description ?? row.description,
						templateDescription: row.description,
						from: own ? "organization" : "gallery",
						sourceIds: own
							? (row.lineage?.chain.map(({ blueprintId }) => blueprintId) ?? [])
							: [],
					},
				];
			}),
			next: page.length > 50 ? page[49]!.row.id : undefined,
		};
	},
	"osWorkspaces/blueprints/galleryStarter": (input: {
		blueprintId: string;
	}) => {
		const page = localGalleryPage(input.blueprintId);
		const definition = latestRevision(
			state.blueprintRevisions.filter(
				(row) => row.blueprintId === input.blueprintId,
			),
		)?.definition;
		const starter = definition ? singleAppStarter(definition) : null;
		if (!starter)
			throw new RpcError(
				"UNPROCESSABLE_CONTENT",
				"This template sets up a whole workspace; install it from Templates",
			);
		return {
			starter: {
				id: page.id,
				name: page.name,
				description: page.description,
				organizationName: page.organizationName,
				featured: page.featured,
				publishedAt: page.publishedAt,
				...starter,
			},
		};
	},
	"osWorkspaces/blueprints/setFeatured": (input: {
		blueprintId: string;
		featured: boolean;
	}) => {
		const page = localGalleryPage(input.blueprintId);
		state.featuredBlueprintIds = state.featuredBlueprintIds.filter(
			(id) => id !== input.blueprintId,
		);
		if (input.featured) state.featuredBlueprintIds.push(input.blueprintId);
		return {
			item: {
				id: page.id,
				name: page.name,
				description: page.description,
				gadgetCount: page.apps.length,
				previewApps: page.apps.slice(0, 6),
				organizationName: page.organizationName,
				publishedAt: page.publishedAt,
				featured: input.featured,
			},
		};
	},
	"osWorkspaces/blueprints/saveWorkspace": (input: {
		workspaceId: string;
		name: string;
		description?: string;
		starterContent?: OsBlueprintDefinition["starterContent"];
	}) => {
		findWorkspace(input.workspaceId);
		if (state.blueprints.some((row) => row.name === input.name)) {
			throw new RpcError(
				"CONFLICT",
				"A template with this name already exists",
			);
		}
		const gadgets = state.gadgets
			.filter(
				(row) =>
					row.workspaceId === input.workspaceId && row.status === "active",
			)
			.map((gadget) => {
				const revision = state.gadgetRevisions.find(
					(row) => row.id === gadget.currentRevisionId,
				);
				if (!revision)
					throw new RpcError(
						"BAD_REQUEST",
						`Commit a revision of ${gadget.name} before saving a template`,
					);
				const files = state.gadgetCode[revision.id];
				if (revision.manifest.entry === APP_RUNTIME_ENTRY && !files) {
					throw new RpcError(
						"BAD_REQUEST",
						`Runtime app ${gadget.name} has no source files at its current revision`,
					);
				}
				return structuredClone({
					name: gadget.name,
					manifest: revision.manifest,
					...(files ? { files } : {}),
				});
			});
		const createdAt = now();
		const revisionId = nextId();
		const blueprint: OsBlueprint = {
			id: nextId(),
			organizationId: ORG_ID,
			name: input.name,
			description: input.description ?? null,
			status: "draft",
			visibility: "org",
			currentRevisionId: revisionId,
			lineage: null,
			createdByKind: "user",
			createdById: "dev-operator",
			createdAt,
			updatedAt: createdAt,
		};
		const revision: OsBlueprintRevision = {
			id: revisionId,
			organizationId: ORG_ID,
			blueprintId: blueprint.id,
			revision: 1,
			definition: {
				gadgets,
				requirements: null,
				...(input.starterContent && { starterContent: input.starterContent }),
			},
			createdByKind: "user",
			createdById: "dev-operator",
			createdAt,
			publishedAt: null,
		};
		state.blueprints.push(blueprint);
		state.blueprintRevisions.push(revision);
		return { blueprint, revision };
	},
	"osWorkspaces/blueprints/create": (input: {
		name: string;
		description?: string;
	}) => {
		const blueprint: OsBlueprint = {
			id: nextId(),
			organizationId: ORG_ID,
			name: input.name,
			description: input.description ?? null,
			status: "draft",
			visibility: "org",
			currentRevisionId: null,
			lineage: null,
			createdByKind: "user",
			createdById: "dev-operator",
			createdAt: now(),
			updatedAt: now(),
		};
		state.blueprints.push(blueprint);
		return { blueprint };
	},
	"osWorkspaces/blueprints/get": (input: { blueprintId: string }) => {
		const blueprint = findBlueprint(input.blueprintId);
		const currentRevision = latestRevision(
			state.blueprintRevisions.filter(
				(row) => row.blueprintId === blueprint.id,
			),
		);
		return { blueprint, currentRevision };
	},
	"osWorkspaces/blueprints/revise": (input: {
		blueprintId: string;
		definition: OsBlueprintRevision["definition"];
		expectedRevision?: number;
	}) => {
		const blueprint = findBlueprint(input.blueprintId);
		const current = latestRevision(
			state.blueprintRevisions.filter(
				(row) => row.blueprintId === blueprint.id,
			),
		);
		const currentNumber = current?.revision ?? 0;
		if (
			input.expectedRevision !== undefined &&
			input.expectedRevision !== currentNumber
		) {
			throw revisionConflict(input.expectedRevision, current?.revision ?? null);
		}
		const revision: OsBlueprintRevision = {
			id: nextId(),
			organizationId: ORG_ID,
			blueprintId: blueprint.id,
			revision: currentNumber + 1,
			definition: {
				gadgets: input.definition.gadgets ?? [],
				requirements: input.definition.requirements ?? null,
			},
			createdByKind: "user",
			createdById: "dev-operator",
			createdAt: now(),
			publishedAt: null,
		};
		state.blueprintRevisions.push(revision);
		blueprint.currentRevisionId = revision.id;
		blueprint.updatedAt = revision.createdAt;
		return { blueprint, revision };
	},
	"osWorkspaces/blueprints/publish": (input: { blueprintId: string }) => {
		const blueprint = findBlueprint(input.blueprintId);
		const revision = latestRevision(
			state.blueprintRevisions.filter(
				(row) => row.blueprintId === blueprint.id,
			),
		);
		if (!revision) {
			throw new RpcError("BAD_REQUEST", "Blueprint has no revision to publish");
		}
		blueprint.status = "published";
		blueprint.updatedAt = now();
		revision.publishedAt = blueprint.updatedAt;
		return { blueprint, revision };
	},
	"osWorkspaces/blueprints/setVisibility": (input: {
		blueprintId: string;
		visibility: OsBlueprint["visibility"];
	}) => {
		const blueprint = findBlueprint(input.blueprintId);
		if (blueprint.status !== "published") {
			throw new RpcError(
				"BAD_REQUEST",
				"Only a published blueprint can change catalog visibility",
			);
		}
		blueprint.visibility = input.visibility;
		blueprint.updatedAt = now();
		return { blueprint };
	},
	"osWorkspaces/blueprints/export": (input: {
		blueprintId: string;
		revisionId?: string;
	}) => {
		const blueprint = findBlueprint(input.blueprintId);
		const revision = input.revisionId
			? state.blueprintRevisions.find(
					(row) =>
						row.id === input.revisionId && row.blueprintId === blueprint.id,
				)
			: latestRevision(
					state.blueprintRevisions.filter(
						(row) => row.blueprintId === blueprint.id,
					),
				);
		if (!revision) {
			throw new RpcError("BAD_REQUEST", "Blueprint has no revision to export");
		}
		const portableExport: OsBlueprintExport = {
			envelopeVersion: 1,
			exportedAt: now(),
			exportedByKind: "user",
			source: {
				organizationId: ORG_ID,
				organizationName: "Tedix local",
				blueprintId: blueprint.id,
				blueprintName: blueprint.name,
				revisionId: revision.id,
				revision: revision.revision,
				definitionSha256: "a".repeat(64),
				forkedAt: now(),
				via: "export",
				attested: true,
			},
			blueprint: {
				name: blueprint.name,
				description: blueprint.description,
				status: blueprint.status,
			},
			revision: {
				revision: revision.revision,
				createdAt: revision.createdAt,
				publishedAt: revision.publishedAt,
				createdByKind: revision.createdByKind,
			},
			definition: revision.definition,
			lineage: blueprint.lineage,
		};
		return { export: portableExport };
	},
	"osWorkspaces/blueprints/import": (input: {
		export: OsBlueprintExport;
		name?: string;
	}) => {
		const name = input.name ?? input.export.blueprint.name;
		if (state.blueprints.some((row) => row.name === name)) {
			throw new RpcError(
				"CONFLICT",
				"A template with this name already exists in the organization",
			);
		}
		const createdAt = now();
		const blueprintId = nextId();
		const revisionId = nextId();
		const inherited = (input.export.lineage?.chain ?? []).map((entry) => ({
			...entry,
			attested: false,
		}));
		const chain = [
			{ ...input.export.source, attested: false as const },
			...inherited,
		];
		const blueprint: OsBlueprint = {
			id: blueprintId,
			organizationId: ORG_ID,
			name,
			description: input.export.blueprint.description,
			status: "draft",
			visibility: "org",
			currentRevisionId: revisionId,
			lineage: {
				version: 1,
				chain: chain.slice(0, 20),
				truncated:
					chain.length > 20 || (input.export.lineage?.truncated ?? false),
			},
			createdByKind: "user",
			createdById: "dev-operator",
			createdAt,
			updatedAt: createdAt,
		};
		const revision: OsBlueprintRevision = {
			id: revisionId,
			organizationId: ORG_ID,
			blueprintId,
			revision: 1,
			definition: input.export.definition,
			createdByKind: "user",
			createdById: "dev-operator",
			createdAt,
			publishedAt: null,
		};
		state.blueprints.push(blueprint);
		state.blueprintRevisions.push(revision);
		return { blueprint, revision };
	},
	"osWorkspaces/blueprints/instantiate": (input: {
		blueprintId: string;
		workspaceName: string;
		description?: string;
		resourceBindings?: Array<{
			slot: string;
			selection: Omit<
				OsWorkspaceResource,
				| "id"
				| "organizationId"
				| "workspaceId"
				| "slot"
				| "status"
				| "createdByKind"
				| "createdById"
				| "createdAt"
				| "updatedAt"
				| "removedAt"
			>;
		}>;
	}) => {
		const blueprint = findBlueprint(input.blueprintId);
		if (blueprint.status !== "published") {
			throw new RpcError(
				"BAD_REQUEST",
				"Only a published blueprint instantiates",
			);
		}
		const revision = latestRevision(
			state.blueprintRevisions.filter(
				(row) => row.blueprintId === blueprint.id,
			),
		);
		if (!revision) {
			throw new RpcError("BAD_REQUEST", "Published blueprint has no revision");
		}
		if (state.workspaces.some((row) => row.name === input.workspaceName)) {
			throw new RpcError("CONFLICT", "Workspace name already taken");
		}
		const createdAt = now();
		// The local surface resolves no tenant state, so it reports exactly what
		// the real preflight reports when nothing was resolved: `not_configured`
		// with an empty decision trail. It never fabricates satisfied pins.
		const preflight: OsBlueprintPreflight = {
			blueprintId: blueprint.id,
			revisionId: revision.id,
			revision: revision.revision,
			status: "not_configured",
			instantiateAllowed: true,
			targetTediId: null,
			requirements: null,
			decisions: [],
			blockingReasons: [],
			configurationReasons: [],
			consentReasons: [],
			resolvedAt: createdAt,
		};
		const workspace: OsWorkspace = {
			id: nextId(),
			organizationId: ORG_ID,
			name: input.workspaceName,
			description: input.description ?? blueprint.description,
			status: "active",
			sourceBlueprintId: blueprint.id,
			sourceBlueprintRevisionId: revision.id,
			sourceBlueprintRevisionNumber: revision.revision,
			instantiationPreflight: preflight,
			rollbackReference: null,
			blueprintDecision: null,
			createdByKind: "user",
			createdById: "dev-operator",
			createdAt,
			updatedAt: createdAt,
			visibility: "org",
			ownerUserId: null,
		};
		state.workspaces.push(workspace);
		const resources = (input.resourceBindings ?? []).map((binding) => {
			const resource: OsWorkspaceResource = {
				...binding.selection,
				id: nextId(),
				organizationId: ORG_ID,
				workspaceId: workspace.id,
				slot: binding.slot,
				status: "active",
				createdByKind: "user",
				createdById: "dev-operator",
				createdAt,
				updatedAt: createdAt,
				removedAt: null,
			};
			state.workspaceResources.push(resource);
			return resource;
		});
		const gadgets = revision.definition.gadgets.map((declared) => {
			const gadget: OsGadget = {
				id: nextId(),
				organizationId: ORG_ID,
				workspaceId: workspace.id,
				name: declared.name,
				description: null,
				status: "active",
				currentRevisionId: null,
				sourceBlueprintRevisionId: revision.id,
				createdByKind: "user",
				createdById: "dev-operator",
				createdAt,
				updatedAt: createdAt,
			};
			const gadgetRevision: OsGadgetRevision = {
				id: nextId(),
				organizationId: ORG_ID,
				gadgetId: gadget.id,
				revision: 1,
				manifest: declared.manifest,
				sourceArtifactRef: null,
				createdByKind: "user",
				createdById: "dev-operator",
				createdAt,
			};
			gadget.currentRevisionId = gadgetRevision.id;
			state.gadgets.push(gadget);
			state.gadgetRevisions.push(gadgetRevision);
			if (declared.files) state.gadgetCode[gadgetRevision.id] = declared.files;
			return { gadget, revision: gadgetRevision };
		});
		return { workspace, blueprint, revision, preflight, resources, gadgets };
	},
	"osWorkspaces/blueprints/instantiateFromGallery": (
		input: z.input<typeof instantiateGalleryBlueprintInput>,
	) => {
		const source = findBlueprint(input.blueprintId);
		if (source.status !== "published" || source.visibility !== "catalog") {
			throw new RpcError("NOT_FOUND", "OS blueprint not found");
		}
		const sourceRevision = latestRevision(
			state.blueprintRevisions.filter((row) => row.blueprintId === source.id),
		);
		if (!sourceRevision) {
			throw new RpcError("NOT_FOUND", "OS blueprint not found");
		}
		if (
			state.workspaces.some(
				(workspace) => workspace.name === input.workspaceName,
			)
		)
			throw new RpcError("CONFLICT", "Workspace name already taken");
		if (
			Boolean(sourceRevision.definition.starterContent) !==
			Boolean(input.starterSetup)
		)
			throw new RpcError(
				"BAD_REQUEST",
				"Review the current template and enter a start date and buddy before creating the workspace.",
			);
		const choices = new Map(
			input.sheetInputs?.map(({ slot, source }) => [slot, source]),
		);
		const sheets = gallerySheetInputs(sourceRevision.definition).map(
			({ slot, label, columns }) => {
				const choice = choices.get(slot);
				if (choice === "sample" && columns.length)
					return {
						slot,
						title: `${label} (sample)`,
						content: starterSampleSheet(columns, new Date()),
					};
				const source = state.outputs.find(
					(output) => output.id === choice && output.status === "active",
				);
				const revision = state.outputRevisions.find(
					({ id }) => id === source?.currentRevisionId,
				);
				if (
					source &&
					revision?.content.kind === "sheet" &&
					state.workspaces.some(
						(workspace) =>
							workspace.id === source.workspaceId &&
							workspace.visibility === "org" &&
							workspace.status === "active",
					)
				)
					return { slot, title: source.title, content: revision.content };
				throw new RpcError("BAD_REQUEST", `Choose a sheet for “${label}”.`);
			},
		);
		const createdAt = now();
		const blueprintId = nextId();
		const revisionId = nextId();
		const blueprint: OsBlueprint = {
			...source,
			id: blueprintId,
			name: `${source.name} copy`,
			description:
				`${source.description ?? ""}\n\nImported from the blueprint gallery: "${source.name}" by Tedix local.`.trim(),
			visibility: "org",
			currentRevisionId: revisionId,
			createdAt,
			updatedAt: createdAt,
		};
		const revision: OsBlueprintRevision = {
			...sourceRevision,
			id: revisionId,
			blueprintId,
			revision: 1,
			createdAt,
		};
		state.blueprints.push(blueprint);
		state.blueprintRevisions.push(revision);
		const result = blueprintHandlers["osWorkspaces/blueprints/instantiate"]!(
			{
				blueprintId,
				workspaceName: input.workspaceName,
				resourceBindings: input.resourceBindings,
			} as never,
			"",
		) as z.output<typeof instantiateBlueprintOutput>;
		for (const { slot, title, content } of sheets) {
			const { output } = outputHandlers["osWorkspaces/outputs/create"]!({
				kind: "sheet",
				workspaceId: result.workspace.id,
				title,
				content,
			} as never) as { output: OsOutput; revision: OsOutputRevision };
			const resource: OsWorkspaceResource = {
				id: nextId(),
				organizationId: ORG_ID,
				workspaceId: result.workspace.id,
				slot,
				providerId: "tedix",
				connectionScope: "tenant",
				personalOwnerUserId: null,
				connectionInstanceId: null,
				requiredScopes: [],
				providerAccess: null,
				resourceType: "output",
				providerResourceId: output.id,
				name: output.title,
				metadata: { kind: "sheet" },
				status: "active",
				createdByKind: "user",
				createdById: "dev-operator",
				createdAt,
				updatedAt: createdAt,
				removedAt: null,
			};
			state.workspaceResources.push(resource);
			result.resources.push(resource);
		}
		return result;
	},
};
