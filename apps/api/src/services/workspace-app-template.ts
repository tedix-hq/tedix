import { call } from "@orpc/server";
import {
	AddAppTemplateInputSchema,
	AppTemplateRefSchema,
} from "@tedix/api-contract/schemas/workspace-chat-action";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import { singleAppStarter } from "@tedix/api-contract/utils/os-app-starter";
import {
	appStarterSlots,
	freeSlot,
	isLinkedArea,
	isSheetLink,
	remapManifestSlots,
	withProjectSlot,
} from "@tedix/api-contract/utils/os-app-starter-slots";
import type { z } from "zod";
import { organizationOsOrigins } from "../rpc/organization-os-origin";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { osWorkspacesContractRouter } from "../rpc/routers/os-workspaces";
import { blueprintRouter } from "../rpc/routers/os-workspace-blueprint-router";

type TemplateRef = z.infer<typeof AppTemplateRefSchema>;

/** The one app a published template adds to a workspace, with its open slots. */
async function readStarter(context: BaseContext, input: TemplateRef) {
	if (input.from === "gallery") {
		const { starter } = await call(
			blueprintRouter.galleryStarter,
			{ blueprintId: input.blueprintId },
			{ context },
		);
		return {
			name: starter.name,
			description: starter.description,
			organizationName: starter.organizationName as string | null,
			app: starter.app,
			slots: appStarterSlots(starter.app, starter.resources),
		};
	}
	const { blueprint, currentRevision } = await call(
		blueprintRouter.get,
		{ blueprintId: input.blueprintId },
		{ context },
	);
	const starter =
		blueprint.status === "published" && currentRevision
			? singleAppStarter(currentRevision.definition)
			: null;
	if (!starter)
		throw createError(
			ErrorCodes.UNPROCESSABLE_CONTENT,
			"Only a published template with one ordinary app can be added to a workspace. Install this template as a new workspace instead.",
		);
	return {
		name: blueprint.name,
		description: blueprint.description,
		organizationName: null,
		app: starter.app,
		slots: appStarterSlots(starter.app, starter.resources),
	};
}

/** What a template's app needs, without its source. */
export async function describeAppTemplate(context: BaseContext, raw: unknown) {
	const input = AppTemplateRefSchema.parse(raw);
	const { app, ...starter } = await readStarter(context, input);
	return {
		...starter,
		app: {
			name: app.name,
			description: app.manifest.description ?? null,
		},
	};
}

/**
 * Adds a template's app to one workspace the way the app gallery does: link
 * the chosen sheets and Work area, create the app, then save its first
 * version. Everything is checked before the first write.
 */
export async function addAppTemplate(
	context: BaseContext,
	workspaceId: string,
	raw: unknown,
) {
	const input = AddAppTemplateInputSchema.parse(raw);
	const rpc = { context };
	const { resources, gadgets, outputs } = osWorkspacesContractRouter;
	const [starter, existing] = await Promise.all([
		readStarter(context, input),
		call(resources.list, { workspaceId, limit: 200 }, rpc),
	]);
	const unknownSlot = Object.keys(input.sheets).find(
		(slot) =>
			!starter.slots.some(
				(row) => row.slot === slot && row.resourceType === "output",
			),
	);
	if (unknownSlot)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`This template has no sheet slot named "${unknownSlot}". Read its slots first.`,
		);
	const projectSlot = starter.slots.find(
		(row) => row.resourceType === "project",
	)?.slot;
	const area = projectSlot
		? existing.items.find(
				(row) => row.id === input.areaResourceId && isLinkedArea(row),
			)
		: undefined;
	if (projectSlot && !area)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This template shows one Work area. Choose an area that is linked to this workspace.",
		);
	const sheets = await Promise.all(
		Object.entries(input.sheets).map(async ([slot, outputId]) => {
			const { output } = await call(outputs.get, { outputId }, rpc);
			if (
				output.workspaceId !== workspaceId ||
				output.kind !== "sheet" ||
				output.status !== "active"
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Choose an active sheet in this workspace for "${slot}".`,
				);
			return { slot, id: output.id, title: output.title };
		}),
	);

	const name = input.name ?? starter.app.name;
	const { items: apps } = await call(
		gadgets.list,
		{ workspaceId, limit: 200 },
		rpc,
	);
	const sameName = apps.find((app) => app.name === name);
	if (sameName?.currentRevisionId || sameName?.status === "archived")
		throw createError(
			ErrorCodes.CONFLICT,
			"An app with this name already exists in the workspace",
		);

	let started = false;
	const wrote = <T>(result: T) => {
		started = true;
		return result;
	};
	try {
		return await add();
	} catch (error) {
		// Some links or an app without a version may exist by now, so this is no
		// clean refusal. Adding the template again reuses them.
		if (started)
			throw new Error(
				`The template was not added completely: ${error instanceof Error ? error.message : String(error)}. Add it again with the same name to finish.`,
				{ cause: error },
			);
		throw error;
	}

	async function add() {
		// Slot names stay reserved after a source is disconnected.
		const taken = new Set(
			existing.items.flatMap((row) => (row.slot ? [row.slot] : [])),
		);
		const slotMap = new Map<string, string>();
		const assign = (slot: string, assigned: string) => {
			taken.add(assigned);
			slotMap.set(slot, assigned);
		};
		const bind = async (row: OsWorkspaceResource, preferred: string) => {
			if (row.slot) return row.slot;
			const slot = freeSlot(preferred, taken);
			wrote(
				await call(
					resources.rename,
					{
						workspaceId,
						resourceId: row.id,
						slot,
						expectedUpdatedAt: row.updatedAt,
					},
					rpc,
				),
			);
			return slot;
		};
		if (projectSlot && area) assign(projectSlot, await bind(area, projectSlot));
		for (const sheet of sheets) {
			const link = existing.items.find(
				(row) => row.status === "active" && isSheetLink(row, sheet.id),
			);
			if (link) {
				assign(sheet.slot, await bind(link, sheet.slot));
				continue;
			}
			const slot = freeSlot(sheet.slot, taken);
			const { resource } = wrote(
				await call(
					resources.create,
					{
						workspaceId,
						slot,
						selection: {
							providerId: "tedix",
							connectionScope: "tenant",
							resourceType: "output",
							providerResourceId: sheet.id,
							name: sheet.title,
							requiredScopes: [],
							metadata: {},
						},
					},
					rpc,
				),
			);
			assign(sheet.slot, resource.slot ?? slot);
		}
		const open = starter.slots.filter(({ slot }) => !slotMap.has(slot));
		for (const { slot } of open) assign(slot, freeSlot(slot, taken));

		const remapped = remapManifestSlots(starter.app.manifest, slotMap);
		const manifest =
			projectSlot && area
				? withProjectSlot(remapped, {
						slot: slotMap.get(projectSlot)!,
						projectId: area.providerResourceId,
						baseUrl:
							(await organizationOsOrigins(context))[0] ?? context.env.OS_URL,
					})
				: remapped;
		// An app an earlier try created but never gave a version is used again.
		const app =
			sameName ??
			wrote(
				await call(
					gadgets.create,
					{
						workspaceId,
						name,
						description:
							starter.app.manifest.description ??
							starter.description ??
							undefined,
					},
					rpc,
				),
			).gadget;
		const { revision } = wrote(
			await call(
				gadgets.revise,
				{
					workspaceId,
					gadgetId: app.id,
					manifest,
					...(starter.app.files ? { files: starter.app.files } : {}),
					expectedRevision: 0,
				},
				rpc,
			),
		);
		return {
			id: app.id,
			name: app.name,
			revision: revision.revision,
			revisionId: revision.id,
			/** Sheets the person still has to choose. */
			openSlots: open.map(({ slot, label }) => ({ slot, label })),
		};
	}
}
