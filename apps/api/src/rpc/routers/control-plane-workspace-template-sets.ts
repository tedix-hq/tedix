import {
	createWorkspaceTemplateSet,
	getWorkspaceTemplateSetById,
	listWorkspaceTemplateSets,
} from "@tedix/db/queries/control-plane/definitions";
import {
	listWorkspaceTemplateSetRevisions,
	publishWorkspaceTemplateSetRevision,
	rollbackWorkspaceTemplateSetRevision,
} from "@tedix/db/queries/control-plane/revisions";
import type { WorkspaceTemplateSetDefinition } from "@tedix/db/schema/control-plane";
import { diffControlPlaneJson } from "../../services/control-plane-revision-diff";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { assertRowDependentsClear } from "../row-dependents";
import {
	assertOwnedControlPlaneRecord,
	assertOwnedTedi,
	assertReadableControlPlaneRecord,
	listOrganizationId,
	resolveCreateScope,
} from "./control-plane-access";
import { authedOs } from "./control-plane-implementer";
import { publishedBy, unwrapRevision } from "./control-plane-revision-helpers";

export const listWorkspaceTemplateSetsProcedure =
	authedOs.listWorkspaceTemplateSets
		.use(AUTHZ.settingsRead)
		.handler(async ({ input, context }) => {
			const organizationId = listOrganizationId(context, input.organizationId);
			const sets = await listWorkspaceTemplateSets(context.db, {
				organizationId,
				includeSystem: input.includeSystem,
			});
			return { data: sets };
		});

export const getWorkspaceTemplateSetProcedure = authedOs.getWorkspaceTemplateSet
	.use(AUTHZ.settingsRead)
	.handler(async ({ input, context }) => {
		requireOrgId(context);
		const set = await getWorkspaceTemplateSetById(context.db, input.id);
		assertReadableControlPlaneRecord(
			context,
			set,
			"Workspace template set not found",
		);
		return set;
	});

export const createWorkspaceTemplateSetProcedure =
	authedOs.createWorkspaceTemplateSet
		.use(AUTHZ.settingsWrite)
		.handler(async ({ input, context }) => {
			const orgId = requireOrgId(context);
			if (input.organizationId && input.organizationId !== orgId) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Cannot create workspace template set attributed to another organization",
				);
			}
			const set = await createWorkspaceTemplateSet(context.db, {
				name: input.name,
				slug: input.slug,
				description: input.description ?? null,
				scope: resolveCreateScope(context, input.scope),
				templates: input.templates as WorkspaceTemplateSetDefinition,
				organizationId: input.organizationId ?? orgId,
				publishedBy: publishedBy(context),
				changeSummary: "Initial revision",
			});
			return set;
		});

export const listWorkspaceTemplateSetRevisionsProcedure =
	authedOs.listWorkspaceTemplateSetRevisions
		.use(AUTHZ.settingsRead)
		.handler(async ({ input, context }) => {
			requireOrgId(context);
			const source = await getWorkspaceTemplateSetById(context.db, input.id);
			assertReadableControlPlaneRecord(
				context,
				source,
				"Workspace template set not found",
			);
			return {
				data: await listWorkspaceTemplateSetRevisions(context.db, input.id),
			};
		});

export const publishWorkspaceTemplateSetRevisionProcedure =
	authedOs.publishWorkspaceTemplateSetRevision
		.use(AUTHZ.settingsWrite)
		.handler(async ({ input, context }) => {
			const orgId = requireOrgId(context);
			const existing = await getWorkspaceTemplateSetById(context.db, input.id);
			assertOwnedControlPlaneRecord(
				context,
				existing,
				"Workspace template set not found",
			);
			if (input.status != null && input.status !== "active")
				await assertRowDependentsClear(
					context,
					{
						kind: "workspace_template_set",
						id: input.id,
						orgId: existing?.organizationId ?? orgId,
						noun: "workspace template set",
						action: "archived",
					},
					input.acknowledgeDependents,
				);
			return unwrapRevision(
				await publishWorkspaceTemplateSetRevision(context.db, {
					revisionId: input.id,
					expectedVersion: input.expectedVersion,
					changeSummary: input.changeSummary,
					publishedBy: publishedBy(context),
					name: input.name,
					description: input.description,
					templates: input.templates as
						| WorkspaceTemplateSetDefinition
						| undefined,
					status: input.status,
				}),
				"Workspace template set not found",
			);
		});

export const diffWorkspaceTemplateSetRevisionsProcedure =
	authedOs.diffWorkspaceTemplateSetRevisions
		.use(AUTHZ.settingsRead)
		.handler(async ({ input, context }) => {
			requireOrgId(context);
			const [from, to] = await Promise.all([
				getWorkspaceTemplateSetById(context.db, input.id),
				getWorkspaceTemplateSetById(context.db, input.otherId),
			]);
			assertReadableControlPlaneRecord(
				context,
				from,
				"Workspace template set not found",
			);
			assertReadableControlPlaneRecord(
				context,
				to,
				"Workspace template set not found",
			);
			if (
				from.scope !== to.scope ||
				from.slug !== to.slug ||
				from.organizationId !== to.organizationId
			) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Revisions do not belong to the same workspace template set",
				);
			}
			return {
				fromRevisionId: from.id,
				toRevisionId: to.id,
				changes: diffControlPlaneJson(from.templates, to.templates),
			};
		});

export const rollbackWorkspaceTemplateSetRevisionProcedure =
	authedOs.rollbackWorkspaceTemplateSetRevision
		.use(AUTHZ.settingsWrite)
		.handler(async ({ input, context }) => {
			const organizationId = await assertOwnedTedi(context, input.tediId);
			const [current, target] = await Promise.all([
				getWorkspaceTemplateSetById(context.db, input.id),
				getWorkspaceTemplateSetById(context.db, input.targetRevisionId),
			]);
			assertOwnedControlPlaneRecord(
				context,
				current,
				"Workspace template set not found",
			);
			assertOwnedControlPlaneRecord(
				context,
				target,
				"Workspace template set not found",
			);
			return unwrapRevision(
				await rollbackWorkspaceTemplateSetRevision(context.db, {
					organizationId,
					tediId: input.tediId,
					currentRevisionId: input.id,
					targetRevisionId: input.targetRevisionId,
					expectedVersion: input.expectedVersion,
					changeSummary: input.changeSummary,
					publishedBy: publishedBy(context),
				}),
				"Workspace template set not found",
			);
		});

export const deleteWorkspaceTemplateSetProcedure =
	authedOs.deleteWorkspaceTemplateSet
		.use(AUTHZ.settingsWrite)
		.handler(async ({ input, context }) => {
			const orgId = requireOrgId(context);
			const existing = await getWorkspaceTemplateSetById(context.db, input.id);
			assertOwnedControlPlaneRecord(
				context,
				existing,
				"Workspace template set not found",
			);
			await assertRowDependentsClear(
				context,
				{
					kind: "workspace_template_set",
					id: input.id,
					orgId: existing?.organizationId ?? orgId,
					noun: "workspace template set",
					action: "archived",
				},
				input.acknowledgeDependents,
			);
			unwrapRevision(
				await publishWorkspaceTemplateSetRevision(context.db, {
					revisionId: input.id,
					status: "archived",
					changeSummary: "Archived definition",
					publishedBy: publishedBy(context),
				}),
				"Workspace template set not found",
			);
			return { success: true as const };
		});
