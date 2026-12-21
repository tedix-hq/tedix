import { call } from "@orpc/server";
import {
	workSourceManifest,
	workViewRole,
} from "@tedix/api-contract/assets/work-view-blueprint";
import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { factorySourcesFromManifest } from "@tedix/api-contract/utils/card-review-manifest";
import {
	listCardSourceApps,
	listOsWorkApps,
} from "@tedix/db/queries/os-workspaces/work-apps";
import type * as z from "zod";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { requireOrgId } from "../rpc/org-scope";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { osWorkspacesContractRouter } from "../rpc/routers/os-workspaces";
import { mapGadgetRevision } from "../rpc/routers/workspace-mappers";

export async function workAppInventory(context: BaseContext) {
	const [apps, sourceApps, spaces] = await Promise.all([
		call(
			osWorkspacesContractRouter.gadgets.workApps,
			{ limit: 200 },
			{ context },
		),
		listCardSourceApps(context.db, {
			organizationId: requireOrgId(context),
			limit: 201,
		}),
		call(
			osWorkspacesContractRouter.workspaces.list,
			{ status: "active", limit: 200 },
			{ context },
		),
	]);
	if (apps.truncated || sourceApps.length > 200 || spaces.truncated)
		throw createError(ErrorCodes.CONFLICT, "Work app inventory is incomplete");
	const visible = new Set(spaces.items.map((space) => space.id));
	return {
		...apps,
		spaces,
		// Card review apps need no Work navigation to contribute their sources.
		reviewSources: sourceApps.flatMap(({ gadget, revision }) => {
			if (!visible.has(gadget.workspaceId)) return [];
			let manifest: unknown;
			try {
				manifest = JSON.parse(revision.manifest);
			} catch (error) {
				console.warn({
					event: "card_source_manifest_invalid_json",
					gadgetId: gadget.id,
					revisionId: revision.id,
					exception: safeExceptionTopology(error),
				});
				return [];
			}
			const binding = factorySourcesFromManifest(manifest);
			return binding?.path === "sources" ? binding.sources : [];
		}),
	};
}

export function deckConfigWithReviewSources(
	config: z.infer<typeof DecisionDeckConfigSchema>,
	apps: Awaited<ReturnType<typeof workAppInventory>>,
) {
	const sources = new Map(
		config.factorySources.map((source) => [
			`${source.workspaceId}:${source.cardSheetPrefix}`,
			source,
		]),
	);
	const discovered = [
		...apps.reviewSources,
		...apps.items.flatMap(({ currentRevision }) => {
			const binding = factorySourcesFromManifest(currentRevision.manifest);
			return binding?.path === "sources" ? binding.sources : [];
		}),
	];
	for (const source of discovered) {
		const key = `${source.workspaceId}:${source.cardSheetPrefix}`;
		const configured = sources.get(key);
		// The Deck's own binding wins, but a copy saved without a writing skill
		// takes the review app's, so Ask for changes works from either app.
		if (!configured) sources.set(key, source);
		else if (!configured.run && source.run)
			sources.set(key, { ...configured, run: source.run });
	}
	if (sources.size > 10)
		throw createError(
			ErrorCodes.CONFLICT,
			"Decisions supports at most 10 card sources",
		);
	return { ...config, factorySources: [...sources.values()] };
}

export function appManifest(
	apps: Pick<Awaited<ReturnType<typeof workAppInventory>>, "items">,
	role: "deck" | "feed",
	gadgetId?: string,
	optional = false,
) {
	const candidates = apps.items.filter(
		({ gadget, currentRevision: { manifest } }) =>
			(!gadgetId || gadget.id === gadgetId) &&
			manifest.navigation?.work === role,
	);
	const editable = candidates.filter(
		(app) => workViewRole(app.currentRevision.manifest) === role,
	);
	if (editable.length === 1)
		return workSourceManifest(editable[0]!.currentRevision.manifest);
	if (optional && candidates.length !== 1) return null;
	if (candidates.length !== 1)
		throw createError(
			candidates.length ? ErrorCodes.CONFLICT : ErrorCodes.NOT_FOUND,
			candidates.length
				? "Choose a Work app with gadgetId"
				: "No visible Work app has that role",
		);
	return workSourceManifest(candidates[0]!.currentRevision.manifest);
}

/** Resolve a designated app as data visible to the verified recipient. */
export async function readRecipientDeckConfig(
	context: BaseContext,
	recipientSubject: string,
	gadgetId: string,
) {
	const rows = await listOsWorkApps(
		context.db,
		requireOrgId(context),
		{ userIds: [recipientSubject] },
		201,
	);
	if (rows.length > 200)
		throw createError(ErrorCodes.CONFLICT, "Work app inventory is incomplete");
	const items = rows
		.filter(({ gadget }) => gadget.id === gadgetId)
		.map(({ gadget, revision }) => ({
			gadget,
			currentRevision: mapGadgetRevision(revision),
		}));
	const manifest = appManifest({ items }, "deck", gadgetId);
	return DecisionDeckConfigSchema.parse(manifest!.config);
}
