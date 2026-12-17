import {
	createRuntimeProfile,
	getRuntimeProfileById,
	listRuntimeProfiles,
} from "@tedix/db/queries/control-plane/definitions";
import {
	listRuntimeProfileRevisions,
	publishRuntimeProfileRevision,
	rollbackRuntimeProfileRevision,
} from "@tedix/db/queries/control-plane/revisions";
import type {
	RuntimeProfile,
	RuntimeProfileConfig,
} from "@tedix/db/schema/control-plane";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { diffControlPlaneJson } from "../../services/control-plane-revision-diff";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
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

/**
 * The revision has already been written, so a failed audit write is logged
 * rather than reported as a failed mutation.
 */
async function emitRuntimeProfileAudit(
	context: BaseContext,
	organizationId: string,
	action: string,
	revision: RuntimeProfile,
	extra: Record<string, unknown> = {},
): Promise<void> {
	const actor = auditActor(context);
	await emitAuditEvent(context.db, {
		organizationId,
		actorId: actor.actorId,
		actorType: actor.actorType,
		action,
		resourceType: "runtime_profile",
		resourceId: revision.id,
		metadata: {
			revisionId: revision.id,
			version: revision.version,
			changeSummary: revision.changeSummary ?? null,
			...extra,
		},
		ipAddress: context.headers.get("CF-Connecting-IP"),
		userAgent: context.headers.get("User-Agent"),
	}).catch((err) => {
		console.error(`[ControlPlane] Failed to emit audit event for ${action}`, {
			exception: safeExceptionTopology(err),
		});
	});
}

export const listRuntimeProfilesProcedure = authedOs.listRuntimeProfiles
	.use(AUTHZ.settingsRead)
	.handler(async ({ input, context }) => {
		const organizationId = listOrganizationId(context, input.organizationId);
		const profiles = await listRuntimeProfiles(context.db, {
			organizationId,
			includeSystem: input.includeSystem,
		});
		return { data: profiles };
	});

export const getRuntimeProfileProcedure = authedOs.getRuntimeProfile
	.use(AUTHZ.settingsRead)
	.handler(async ({ input, context }) => {
		requireOrgId(context);
		const profile = await getRuntimeProfileById(context.db, input.id);
		assertReadableControlPlaneRecord(
			context,
			profile,
			"Runtime profile not found",
		);
		return profile;
	});

export const createRuntimeProfileProcedure = authedOs.createRuntimeProfile
	.use(AUTHZ.settingsWrite)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		if (input.organizationId && input.organizationId !== orgId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Cannot create runtime profile attributed to another organization",
			);
		}
		const profile = await createRuntimeProfile(context.db, {
			name: input.name,
			slug: input.slug,
			description: input.description ?? null,
			scope: resolveCreateScope(context, input.scope),
			config: input.config as RuntimeProfileConfig,
			organizationId: input.organizationId ?? orgId,
			publishedBy: publishedBy(context),
			changeSummary: "Initial revision",
		});
		await emitRuntimeProfileAudit(
			context,
			profile.organizationId ?? orgId,
			"runtime_profile.created",
			profile,
		);
		return profile;
	});

export const listRuntimeProfileRevisionsProcedure =
	authedOs.listRuntimeProfileRevisions
		.use(AUTHZ.settingsRead)
		.handler(async ({ input, context }) => {
			requireOrgId(context);
			const source = await getRuntimeProfileById(context.db, input.id);
			assertReadableControlPlaneRecord(
				context,
				source,
				"Runtime profile not found",
			);
			return { data: await listRuntimeProfileRevisions(context.db, input.id) };
		});

export const publishRuntimeProfileRevisionProcedure =
	authedOs.publishRuntimeProfileRevision
		.use(AUTHZ.settingsWrite)
		.handler(async ({ input, context }) => {
			const orgId = requireOrgId(context);
			const existing = await getRuntimeProfileById(context.db, input.id);
			assertOwnedControlPlaneRecord(
				context,
				existing,
				"Runtime profile not found",
			);
			if (input.status != null && input.status !== "active")
				await assertRowDependentsClear(
					context,
					{
						kind: "runtime_profile",
						id: input.id,
						orgId: existing?.organizationId ?? orgId,
						noun: "runtime profile",
						action: "archived",
					},
					input.acknowledgeDependents,
				);
			const revised = unwrapRevision(
				await publishRuntimeProfileRevision(context.db, {
					revisionId: input.id,
					expectedVersion: input.expectedVersion,
					changeSummary: input.changeSummary,
					publishedBy: publishedBy(context),
					name: input.name,
					description: input.description,
					config: input.config as RuntimeProfileConfig | undefined,
					status: input.status,
				}),
				"Runtime profile not found",
			);
			await emitRuntimeProfileAudit(
				context,
				revised.organizationId ?? orgId,
				"runtime_profile.revised",
				revised,
				{ previousRevisionId: input.id },
			);
			return revised;
		});

export const diffRuntimeProfileRevisionsProcedure =
	authedOs.diffRuntimeProfileRevisions
		.use(AUTHZ.settingsRead)
		.handler(async ({ input, context }) => {
			requireOrgId(context);
			const [from, to] = await Promise.all([
				getRuntimeProfileById(context.db, input.id),
				getRuntimeProfileById(context.db, input.otherId),
			]);
			assertReadableControlPlaneRecord(
				context,
				from,
				"Runtime profile not found",
			);
			assertReadableControlPlaneRecord(
				context,
				to,
				"Runtime profile not found",
			);
			if (
				from.scope !== to.scope ||
				from.slug !== to.slug ||
				from.organizationId !== to.organizationId
			) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Revisions do not belong to the same runtime profile",
				);
			}
			return {
				fromRevisionId: from.id,
				toRevisionId: to.id,
				changes: diffControlPlaneJson(from.config, to.config),
			};
		});

export const rollbackRuntimeProfileRevisionProcedure =
	authedOs.rollbackRuntimeProfileRevision
		.use(AUTHZ.settingsWrite)
		.handler(async ({ input, context }) => {
			const organizationId = await assertOwnedTedi(context, input.tediId);
			const [current, target] = await Promise.all([
				getRuntimeProfileById(context.db, input.id),
				getRuntimeProfileById(context.db, input.targetRevisionId),
			]);
			assertOwnedControlPlaneRecord(
				context,
				current,
				"Runtime profile not found",
			);
			assertOwnedControlPlaneRecord(
				context,
				target,
				"Runtime profile not found",
			);
			const rolledBack = unwrapRevision(
				await rollbackRuntimeProfileRevision(context.db, {
					organizationId,
					tediId: input.tediId,
					currentRevisionId: input.id,
					targetRevisionId: input.targetRevisionId,
					expectedVersion: input.expectedVersion,
					changeSummary: input.changeSummary,
					publishedBy: publishedBy(context),
				}),
				"Runtime profile not found",
			);
			await emitRuntimeProfileAudit(
				context,
				organizationId,
				"runtime_profile.rolled_back",
				rolledBack,
				{
					previousRevisionId: input.id,
					restoredFromRevisionId: input.targetRevisionId,
					tediId: input.tediId,
				},
			);
			return rolledBack;
		});

export const deleteRuntimeProfileProcedure = authedOs.deleteRuntimeProfile
	.use(AUTHZ.settingsWrite)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const existing = await getRuntimeProfileById(context.db, input.id);
		assertOwnedControlPlaneRecord(
			context,
			existing,
			"Runtime profile not found",
		);
		await assertRowDependentsClear(
			context,
			{
				kind: "runtime_profile",
				id: input.id,
				orgId: existing?.organizationId ?? orgId,
				noun: "runtime profile",
				action: "archived",
			},
			input.acknowledgeDependents,
		);
		const archived = unwrapRevision(
			await publishRuntimeProfileRevision(context.db, {
				revisionId: input.id,
				status: "archived",
				changeSummary: "Archived definition",
				publishedBy: publishedBy(context),
			}),
			"Runtime profile not found",
		);
		await emitRuntimeProfileAudit(
			context,
			archived.organizationId ?? orgId,
			"runtime_profile.archived",
			archived,
			{ previousRevisionId: input.id },
		);
		return { success: true as const };
	});
