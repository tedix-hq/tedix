import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	createOsBlueprint,
	createOsBlueprintRevision,
	getOsBlueprint,
	getOsBlueprintRevision,
	listOsBlueprintRevisions,
	listOsBlueprints,
	publishOsBlueprintRevision,
	setOsBlueprintVisibility,
} from "@tedix/db/queries/os-workspaces/blueprints";
import { mapBlueprint, mapBlueprintRevision } from "./workspace-mappers";
import { queryDb, resolveCreator } from "./workspace-request-context";
import { rethrowNameConflict, revisionConflict } from "./workspace-errors";
import { requireBlueprint } from "./workspace-guards";
import { requireOrgId } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";

const osWorkspacesOs = implement(osWorkspacesContract).$context<BaseContext>();
const authed = osWorkspacesOs.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);

const publishOs = authed.use(AUTHZ.osPublish);

export const blueprintsList = readOs.blueprints.list.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const rows = await listOsBlueprints(queryDb(context), organizationId, {
			status: input.status,
			limit: input.limit + 1,
		});
		return {
			items: rows.slice(0, input.limit).map(mapBlueprint),
			truncated: rows.length > input.limit,
		};
	},
);

export const blueprintsCreate = authorOs.blueprints.create.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const creator = resolveCreator(context);
		const now = new Date().toISOString();
		try {
			const row = await createOsBlueprint(queryDb(context), {
				id: crypto.randomUUID(),
				organizationId,
				name: input.name,
				description: input.description ?? null,
				status: "draft",
				currentRevisionId: null,
				createdByKind: creator.kind,
				createdById: creator.id,
				createdAt: now,
				updatedAt: now,
			});
			return { blueprint: mapBlueprint(row) };
		} catch (error) {
			rethrowNameConflict(
				error,
				"A blueprint with this name already exists in the organization",
			);
		}
	},
);

export const blueprintsGet = readOs.blueprints.get.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		const currentRevision = blueprint.currentRevisionId
			? await getOsBlueprintRevision(queryDb(context), {
					organizationId: blueprint.organizationId,
					revisionId: blueprint.currentRevisionId,
				})
			: undefined;
		return {
			blueprint: mapBlueprint(blueprint),
			currentRevision: currentRevision
				? mapBlueprintRevision(currentRevision)
				: null,
		};
	},
);

export const blueprintsRevisions = readOs.blueprints.revisions.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		const rows = await listOsBlueprintRevisions(queryDb(context), {
			organizationId: blueprint.organizationId,
			blueprintId: blueprint.id,
		});
		return {
			currentRevisionId: blueprint.currentRevisionId ?? null,
			revisions: rows.map((row) => {
				const { definition: _definition, ...summary } =
					mapBlueprintRevision(row);
				return summary;
			}),
		};
	},
);

export const blueprintsRevise = authorOs.blueprints.revise.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		const creator = resolveCreator(context);
		const db = queryDb(context);
		const result = await createOsBlueprintRevision(db, {
			id: crypto.randomUUID(),
			organizationId: blueprint.organizationId,
			blueprintId: blueprint.id,
			definition: JSON.stringify(input.definition),
			createdByKind: creator.kind,
			createdById: creator.id,
			expectedRevision: input.expectedRevision,
		});
		if (!result.ok) {
			if (result.reason === "blueprint_not_found") {
				throw createError(ErrorCodes.NOT_FOUND, "OS blueprint not found");
			}
			const [latest] = await listOsBlueprintRevisions(
				db,
				{ organizationId: blueprint.organizationId, blueprintId: blueprint.id },
				{ limit: 1 },
			);
			throw revisionConflict(
				"Blueprint",
				input.expectedRevision ?? 0,
				latest?.revision ?? null,
			);
		}
		const advanced = await getOsBlueprint(db, {
			organizationId: blueprint.organizationId,
			blueprintId: blueprint.id,
		});
		return {
			blueprint: mapBlueprint(advanced ?? blueprint),
			revision: mapBlueprintRevision(result.revision),
		};
	},
);

export const blueprintsPublish = publishOs.blueprints.publish.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		if (!blueprint.currentRevisionId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Blueprint has no revision to publish; record one with blueprints.revise first",
			);
		}
		const db = queryDb(context);
		const result = await publishOsBlueprintRevision(db, {
			organizationId: blueprint.organizationId,
			blueprintId: blueprint.id,
			revisionId: blueprint.currentRevisionId,
		});
		if (!result.ok) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Blueprint revision changed concurrently; re-read and publish again",
			);
		}
		const revision = await getOsBlueprintRevision(db, {
			organizationId: blueprint.organizationId,
			revisionId: blueprint.currentRevisionId,
		});
		if (!revision) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Published revision was not observable after the publish batch",
			);
		}
		return {
			blueprint: mapBlueprint(result.blueprint),
			revision: mapBlueprintRevision(revision),
		};
	},
);

export const blueprintsSetVisibility =
	publishOs.blueprints.setVisibility.handler(async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		if (blueprint.status !== "published") {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a published blueprint can change catalog visibility; publish it first",
			);
		}
		const row = await setOsBlueprintVisibility(
			queryDb(context),
			{ organizationId: blueprint.organizationId, blueprintId: blueprint.id },
			input.visibility,
		);
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS blueprint not found");
		}
		return { blueprint: mapBlueprint(row) };
	});
