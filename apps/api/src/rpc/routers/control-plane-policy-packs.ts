import { withCachedCoreRead } from "@tedix/db/core-store/cached";
import {
	createPolicyPack,
	getPolicyPackById,
	listPolicyPacks,
} from "@tedix/db/queries/control-plane/definitions";
import {
	listPolicyPackRevisions,
	publishPolicyPackRevision,
	rebindTediControlPlaneRevision,
	rollbackPolicyPackRevision,
} from "@tedix/db/queries/control-plane/revisions";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import type {
	PolicyPack,
	PolicyPackDefinition,
} from "@tedix/db/schema/control-plane";
import { invalidateConfig, triggerCronSync } from "@tedix/provisioning";
import { invalidateKernelContextCache } from "../../kernel/context-cache";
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
import {
	assertRunnerRulesStayPublished,
	assertValidModelCatalog,
	assertNoModelRoutesPolicyPack,
	assertValidToolGatewayPolicy,
} from "./control-plane-policy-validation";
import { publishedBy, unwrapRevision } from "./control-plane-revision-helpers";
import {
	getProvisioningConfig,
	sanitizeProvisioningError,
} from "./tedis/helpers";

/** Action written on the tedi when its policy pack pin moves to a new revision. */
const TEDI_POLICY_PACK_PINNED_ACTION = "tedi.policy_pack.pinned";

/**
 * Records a policy pin on the tedi itself so its change trail can show who
 * moved it and when. The pin has already been applied, so a failed audit
 * write is logged rather than reported as a failed pin.
 */
async function emitPolicyPinAudit(
	context: BaseContext,
	pin: {
		organizationId: string;
		tediId: string;
		previousRevisionId: string | null;
		revisionId: string;
		version?: number;
		changeReason?: string | null;
		restoredFromRevisionId?: string;
	},
): Promise<void> {
	const actor = auditActor(context);
	await emitAuditEvent(context.db, {
		organizationId: pin.organizationId,
		actorId: actor.actorId,
		actorType: actor.actorType,
		action: TEDI_POLICY_PACK_PINNED_ACTION,
		resourceType: "tedi",
		resourceId: pin.tediId,
		metadata: {
			previousRevisionId: pin.previousRevisionId,
			revisionId: pin.revisionId,
			version: pin.version ?? null,
			changeReason: pin.changeReason ?? null,
			restoredFromRevisionId: pin.restoredFromRevisionId ?? null,
		},
		ipAddress: context.headers.get("CF-Connecting-IP"),
		userAgent: context.headers.get("User-Agent"),
	}).catch((err) => {
		console.error(
			`[ControlPlane] Failed to emit audit event for ${TEDI_POLICY_PACK_PINNED_ACTION}`,
			{ exception: safeExceptionTopology(err) },
		);
	});
}

async function emitPolicyPackAudit(
	context: BaseContext,
	organizationId: string,
	action:
		| "policy_pack.created"
		| "policy_pack.revised"
		| "policy_pack.archived",
	revision: PolicyPack,
): Promise<void> {
	const actor = auditActor(context);
	await emitAuditEvent(context.db, {
		organizationId: revision.organizationId ?? organizationId,
		actorId: actor.actorId,
		actorType: actor.actorType,
		action,
		resourceType: "policy_pack",
		resourceId: revision.id,
		metadata: {
			revisionId: revision.id,
			version: revision.version,
			changeSummary: revision.changeSummary,
		},
		ipAddress: context.headers.get("CF-Connecting-IP"),
		userAgent: context.headers.get("User-Agent"),
	}).catch((err) => {
		console.error(`[ControlPlane] Failed to emit audit event for ${action}`, {
			exception: safeExceptionTopology(err),
		});
	});
}

export const listPolicyPacksProcedure = authedOs.listPolicyPacks
	.use(AUTHZ.settingsRead)
	.handler(async ({ input, context }) => {
		const organizationId = listOrganizationId(context, input.organizationId);
		const packs = await withCachedCoreRead(
			context.env,
			context.db,
			"controlPlane.listPolicyPacks",
			(db) =>
				listPolicyPacks(db, {
					organizationId,
					includeSystem: input.includeSystem,
					target: input.target,
				}),
		);
		return { data: packs };
	});

export const getPolicyPackProcedure = authedOs.getPolicyPack
	.use(AUTHZ.settingsRead)
	.handler(async ({ input, context }) => {
		requireOrgId(context);
		const pack = await getPolicyPackById(context.db, input.id);
		assertReadableControlPlaneRecord(context, pack, "Policy pack not found");
		return pack;
	});

export const createPolicyPackProcedure = authedOs.createPolicyPack
	.use(AUTHZ.settingsWrite)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		if (input.organizationId && input.organizationId !== orgId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Cannot create policy pack attributed to another organization",
			);
		}
		const scope = resolveCreateScope(context, input.scope);
		assertNoModelRoutesPolicyPack({ slug: input.slug }, input.definition);
		await assertValidToolGatewayPolicy(
			context.db,
			{ scope, slug: input.slug },
			input.definition,
		);
		const pack = await createPolicyPack(context.db, {
			name: input.name,
			slug: input.slug,
			description: input.description ?? null,
			scope,
			target: input.target ?? "shared",
			definition: input.definition as PolicyPackDefinition,
			organizationId: scope === "system" ? null : orgId,
			publishedBy: publishedBy(context),
			changeSummary: "Initial revision",
		});
		await emitPolicyPackAudit(context, orgId, "policy_pack.created", pack);
		invalidateKernelContextCache(
			context,
			input.organizationId ?? orgId,
			"policy_pack.created",
		);
		return pack;
	});

export const activatePolicyPackRevisionProcedure =
	authedOs.activatePolicyPackRevision
		.use(AUTHZ.platformAdmin)
		.handler(async ({ input, context }) => {
			if (
				(context.authType !== "user" && context.authType !== "apikey") ||
				context.externalAgentPrincipalId != null ||
				context.tediId != null
			) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Policy activation requires a human or operator API key",
				);
			}
			const tedi = await getTediByIdForOrganization(
				context.db,
				input.tediId,
				input.organizationId,
			);
			if (!tedi) throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
			const revision = await getPolicyPackById(context.db, input.id);
			if (
				!revision ||
				(revision.scope !== "system" &&
					revision.organizationId !== input.organizationId)
			) {
				throw createError(ErrorCodes.NOT_FOUND, "Policy pack not found");
			}
			if (
				revision.status !== "active" ||
				!revision.publishedAt ||
				!["tedi", "shared"].includes(revision.target)
			) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"An active published tedi policy revision is required",
				);
			}
			// An already-applied target retries runtime reconciliation without another audit row.
			if (tedi.policyPackId !== input.id) {
				const applied = await rebindTediControlPlaneRevision(context.db, {
					organizationId: input.organizationId,
					tediId: input.tediId,
					kind: "policy_pack",
					expectedRevisionId: input.expectedRevisionId,
					revisionId: input.id,
					changedBy: publishedBy(context),
					changeReason: input.changeReason,
				});
				if (!applied)
					throw createError(
						ErrorCodes.CONFLICT,
						"The tedi policy pin changed concurrently",
					);
				await emitPolicyPinAudit(context, {
					organizationId: input.organizationId,
					tediId: input.tediId,
					previousRevisionId: input.expectedRevisionId,
					revisionId: input.id,
					version: revision.version,
					changeReason: input.changeReason,
				});
			}
			const config = getProvisioningConfig(tedi, context.env);
			let configInvalidated = false;
			let cronSync: Awaited<ReturnType<typeof triggerCronSync>> | null = null;
			let error: string | null = null;
			if (!config) {
				error = "Tedi runtime route is not configured";
			} else {
				try {
					configInvalidated = await invalidateConfig(config);
					cronSync = await triggerCronSync(config, { forceUpdate: false });
					if (
						!configInvalidated ||
						!cronSync.success ||
						!cronSync.cronBootstrap.ok
					) {
						error =
							"Policy binding applied; runtime reconciliation is incomplete";
					}
				} catch (cause) {
					error = sanitizeProvisioningError(cause);
				}
			}
			let currentRevisionId: string | null = null;
			try {
				const current = await getTediByIdForOrganization(
					context.db,
					input.tediId,
					input.organizationId,
				);
				currentRevisionId = current?.policyPackId ?? null;
				if (currentRevisionId !== input.id)
					error = "The tedi policy pin changed during reconciliation";
			} catch {
				// D1 errors can contain SQL and bound values. Keep the applied binding
				// explicit without exposing internals or implying verified convergence.
				error =
					"Policy binding applied; current policy pin could not be verified";
				console.error("[control-plane] Policy activation readback failed", {
					tediId: input.tediId,
				});
			}
			invalidateKernelContextCache(
				context,
				input.organizationId,
				"policy_pack.activated",
			);
			return {
				bindingApplied: true as const,
				revisionId: input.id,
				currentRevisionId,
				configInvalidated,
				reconciled: error === null,
				cronSync,
				error,
			};
		});

export const listPolicyPackRevisionsProcedure = authedOs.listPolicyPackRevisions
	.use(AUTHZ.settingsRead)
	.handler(async ({ input, context }) => {
		requireOrgId(context);
		const source = await getPolicyPackById(context.db, input.id);
		assertReadableControlPlaneRecord(context, source, "Policy pack not found");
		return { data: await listPolicyPackRevisions(context.db, input.id) };
	});

export const publishPolicyPackRevisionProcedure =
	authedOs.publishPolicyPackRevision
		.use(AUTHZ.settingsWrite)
		.handler(async ({ input, context }) => {
			const orgId = requireOrgId(context);
			const existing = await getPolicyPackById(context.db, input.id);
			assertOwnedControlPlaneRecord(context, existing, "Policy pack not found");
			assertValidModelCatalog(existing?.slug ?? "", input.definition);
			assertNoModelRoutesPolicyPack(existing, input.definition);
			await assertValidToolGatewayPolicy(
				context.db,
				existing,
				input.definition,
			);
			assertRunnerRulesStayPublished(existing, input);
			if (input.status != null && input.status !== "active")
				await assertRowDependentsClear(
					context,
					{
						kind: "policy_pack",
						id: input.id,
						orgId: existing?.organizationId ?? orgId,
						noun: "policy pack",
						action: "archived",
					},
					input.acknowledgeDependents,
				);
			const revised = unwrapRevision(
				await publishPolicyPackRevision(context.db, {
					revisionId: input.id,
					expectedVersion: input.expectedVersion,
					changeSummary: input.changeSummary,
					publishedBy: publishedBy(context),
					name: input.name,
					description: input.description,
					definition: input.definition as PolicyPackDefinition | undefined,
					status: input.status,
				}),
				"Policy pack not found",
			);
			await emitPolicyPackAudit(context, orgId, "policy_pack.revised", revised);
			invalidateKernelContextCache(
				context,
				existing?.organizationId ?? orgId,
				"policy_pack.revised",
			);
			return revised;
		});

export const diffPolicyPackRevisionsProcedure = authedOs.diffPolicyPackRevisions
	.use(AUTHZ.settingsRead)
	.handler(async ({ input, context }) => {
		requireOrgId(context);
		const [from, to] = await Promise.all([
			getPolicyPackById(context.db, input.id),
			getPolicyPackById(context.db, input.otherId),
		]);
		assertReadableControlPlaneRecord(context, from, "Policy pack not found");
		assertReadableControlPlaneRecord(context, to, "Policy pack not found");
		if (
			from.scope !== to.scope ||
			from.slug !== to.slug ||
			from.organizationId !== to.organizationId
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Revisions do not belong to the same policy pack",
			);
		}
		return {
			fromRevisionId: from.id,
			toRevisionId: to.id,
			changes: diffControlPlaneJson(from.definition, to.definition),
		};
	});

export const rollbackPolicyPackRevisionProcedure =
	authedOs.rollbackPolicyPackRevision
		.use(AUTHZ.settingsWrite)
		.handler(async ({ input, context }) => {
			const organizationId = await assertOwnedTedi(context, input.tediId);
			const [current, target] = await Promise.all([
				getPolicyPackById(context.db, input.id),
				getPolicyPackById(context.db, input.targetRevisionId),
			]);
			assertOwnedControlPlaneRecord(context, current, "Policy pack not found");
			assertOwnedControlPlaneRecord(context, target, "Policy pack not found");
			const rolledBack = unwrapRevision(
				await rollbackPolicyPackRevision(context.db, {
					organizationId,
					tediId: input.tediId,
					currentRevisionId: input.id,
					targetRevisionId: input.targetRevisionId,
					expectedVersion: input.expectedVersion,
					changeSummary: input.changeSummary,
					publishedBy: publishedBy(context),
				}),
				"Policy pack not found",
			);
			await emitPolicyPinAudit(context, {
				organizationId,
				tediId: input.tediId,
				previousRevisionId: input.id,
				revisionId: rolledBack.id,
				version: rolledBack.version,
				changeReason: rolledBack.changeSummary,
				restoredFromRevisionId: input.targetRevisionId,
			});
			invalidateKernelContextCache(
				context,
				organizationId,
				"policy_pack.rolled_back",
			);
			return rolledBack;
		});

export const deletePolicyPackProcedure = authedOs.deletePolicyPack
	.use(AUTHZ.settingsWrite)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const existing = await getPolicyPackById(context.db, input.id);
		assertOwnedControlPlaneRecord(context, existing, "Policy pack not found");
		assertRunnerRulesStayPublished(existing, { status: "archived" });
		await assertRowDependentsClear(
			context,
			{
				kind: "policy_pack",
				id: input.id,
				orgId: existing?.organizationId ?? orgId,
				noun: "policy pack",
				action: "archived",
			},
			input.acknowledgeDependents,
		);
		const archived = unwrapRevision(
			await publishPolicyPackRevision(context.db, {
				revisionId: input.id,
				status: "archived",
				changeSummary: "Archived definition",
				publishedBy: publishedBy(context),
			}),
			"Policy pack not found",
		);
		await emitPolicyPackAudit(context, orgId, "policy_pack.archived", archived);
		invalidateKernelContextCache(
			context,
			existing?.organizationId ?? orgId,
			"policy_pack.archived",
		);
		return { success: true as const };
	});
