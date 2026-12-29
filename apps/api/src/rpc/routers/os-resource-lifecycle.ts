import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import type { OsBlueprintWithVisibility } from "@tedix/api-contract/schemas/os-blueprint-gallery";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import {
	deleteOsBlueprint,
	getOsBlueprint,
	updateOsBlueprint,
	restoreOsBlueprint,
} from "@tedix/db/queries/os-workspaces/blueprints";
import { listOsCollaborationProposals } from "@tedix/db/queries/os-workspaces/collaboration";
import {
	deleteOsGadget,
	getOsGadget,
} from "@tedix/db/queries/os-workspaces/gadgets";
import { getOsOutput } from "../../services/workspace-output-storage-reads";
import {
	deleteOsOutput,
	repairDeletedOsOutput,
} from "../../services/workspace-output-storage-writes";
import { getWorkspaceOutputIndexCurrent } from "@tedix/db/queries/workspace-feed/read";
import { listOsShareLinks } from "@tedix/db/queries/os-shares";

import type { OsBlueprintRow } from "@tedix/db/schema/os-blueprints";
import { mapOsOutputRow } from "../../services/os-output-library";
import { parseBlueprintLineage } from "../../services/os-blueprint-portability";
import { assertOsWorkspaceChildVisible } from "../../services/os-workspace-visibility";
import { requireOrgId } from "../org-scope";
import { assertRowDependentsClear } from "../row-dependents";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";

import { requireOwnerAdminWorkItemAuthor } from "./work-items/access-guards";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const authorOs = authed.use(AUTHZ.osAuthor);
const adminOs = authed.use(AUTHZ.osAdmin);

function queryDb(context: BaseContext) {
	return coreQueryDb(context.env);
}

function mapBlueprint(row: OsBlueprintRow): OsBlueprintWithVisibility {
	return { ...row, lineage: parseBlueprintLineage(row.lineage) };
}

async function requireNoActiveShares(
	context: BaseContext,
	resourceType: "gadget" | "output",
	resourceId: string,
) {
	const rows = await listOsShareLinks(queryDb(context), {
		organizationId: requireOrgId(context),
		resourceType,
		resourceId,
	});
	if (rows.some((row) => row.revokedAt === null)) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Revoke every share link before permanently deleting the resource",
		);
	}
}

async function requireBlueprint(context: BaseContext, blueprintId: string) {
	const row = await getOsBlueprint(queryDb(context), {
		organizationId: requireOrgId(context),
		blueprintId,
	});
	if (!row) throw createError(ErrorCodes.NOT_FOUND, "OS blueprint not found");
	return row;
}

const archiveBlueprint = authorOs.blueprints.archive.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		const row = await updateOsBlueprint(
			queryDb(context),
			{ organizationId: blueprint.organizationId, blueprintId: blueprint.id },
			{ status: "archived", visibility: "org" },
		);
		if (!row) throw createError(ErrorCodes.NOT_FOUND, "OS blueprint not found");
		return { blueprint: mapBlueprint(row) };
	},
);

const restoreBlueprint = authorOs.blueprints.restore.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		await requireOwnerAdminWorkItemAuthor(
			context,
			organizationId,
			"Restoring a blueprint",
		);
		const blueprint = await requireBlueprint(context, input.blueprintId);
		if (blueprint.status !== "archived")
			return { blueprint: mapBlueprint(blueprint) };
		const row = await restoreOsBlueprint(queryDb(context), {
			organizationId,
			blueprintId: input.blueprintId,
		});
		if (!row)
			throw createError(
				ErrorCodes.CONFLICT,
				"Blueprint archive has no saved state or changed; re-read the blueprint",
			);
		return { blueprint: mapBlueprint(row) };
	},
);

const deleteBlueprint = adminOs.blueprints.delete.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		if (blueprint.status !== "archived") {
			throw createError(
				ErrorCodes.CONFLICT,
				"Archive the Blueprint before permanently deleting it",
			);
		}
		const removed = await deleteOsBlueprint(queryDb(context), {
			organizationId: blueprint.organizationId,
			blueprintId: blueprint.id,
		});
		if (!removed)
			throw createError(ErrorCodes.NOT_FOUND, "OS blueprint not found");
		return { deleted: true as const };
	},
);

const deleteOutput = adminOs.outputs.delete.handler(
	async ({ input, context }) => {
		const db = queryDb(context);
		const organizationId = requireOrgId(context);
		const params = { organizationId, outputId: input.outputId };
		const output = await getOsOutput(db, params);
		if (!output) {
			const indexed = await getWorkspaceOutputIndexCurrent(db, params);
			if (indexed?.status === "archived") {
				await assertOsWorkspaceChildVisible(
					context,
					organizationId,
					indexed.workspaceId,
					"OS output not found",
				);
				if (
					await repairDeletedOsOutput(
						db,
						{ organizationId, workspaceId: indexed.workspaceId },
						input.outputId,
					)
				)
					return { deleted: true as const };
			}
			throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
		}
		await assertOsWorkspaceChildVisible(
			context,
			output.organizationId,
			output.workspaceId,
			"OS output not found",
		);
		if (output.status !== "archived") {
			throw createError(
				ErrorCodes.CONFLICT,
				"Archive the output before permanently deleting it",
			);
		}
		await requireNoActiveShares(context, "output", output.id);
		const proposals = await listOsCollaborationProposals(
			queryDb(context),
			output.organizationId,
			{ documentType: "output", documentId: output.id, limit: 1 },
		);
		if (proposals.length > 0) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Output has retained collaboration evidence and cannot be permanently deleted",
			);
		}
		await assertRowDependentsClear(
			context,
			{
				kind: "output",
				id: output.id,
				orgId: output.organizationId,
				noun: "output",
				action: "deleted",
			},
			input.acknowledgeDependents,
			queryDb(context),
		);
		const removed = await deleteOsOutput(queryDb(context), {
			organizationId: output.organizationId,
			outputId: output.id,
		});
		if (!removed)
			throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
		return { deleted: true as const, title: output.title };
	},
);

const deleteGadget = adminOs.gadgets.delete.handler(
	async ({ input, context }) => {
		const gadget = await getOsGadget(queryDb(context), {
			organizationId: requireOrgId(context),
			gadgetId: input.gadgetId,
		});
		if (!gadget || gadget.workspaceId !== input.workspaceId) {
			throw createError(ErrorCodes.NOT_FOUND, "OS app not found");
		}
		await assertOsWorkspaceChildVisible(
			context,
			gadget.organizationId,
			gadget.workspaceId,
			"OS app not found",
		);
		if (gadget.status !== "archived") {
			throw createError(
				ErrorCodes.CONFLICT,
				"Archive the app before permanently deleting it",
			);
		}
		await requireNoActiveShares(context, "gadget", gadget.id);
		await assertRowDependentsClear(
			context,
			{
				kind: "gadget",
				workspaceId: gadget.workspaceId,
				id: gadget.id,
				orgId: gadget.organizationId,
				noun: "app",
				action: "deleted",
			},
			input.acknowledgeDependents,
			queryDb(context),
		);
		const removed = await deleteOsGadget(queryDb(context), {
			organizationId: gadget.organizationId,
			gadgetId: gadget.id,
		});
		if (!removed) throw createError(ErrorCodes.NOT_FOUND, "OS app not found");
		return { deleted: true as const };
	},
);

export const osBlueprintLifecycleProcedures = {
	archive: archiveBlueprint,
	restore: restoreBlueprint,
	delete: deleteBlueprint,
};

export const osOutputLifecycleProcedures = { delete: deleteOutput };

export const osGadgetLifecycleProcedures = { delete: deleteGadget };
