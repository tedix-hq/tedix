import { updateTedi } from "@tedix/db/queries/tedis";
import { invalidateKernelContextCache } from "../../../kernel/context-cache";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { auditActor, emitAuditEvent } from "../../audit-helpers";
import {
	AUTHZ,
	authedTedisOs,
	createError,
	ErrorCodes,
	requireTediAccess,
} from "./helpers";

/**
 * Set (or clear) a per-tedi `governanceOverride` so a delegated CTO can flip
 * a tedi between gated and autonomous without mutating shared policy packs.
 *
 * Auth: a tedi administrator plus organization-scoped ownership of the target.
 * This lets a tenant operate its own delegation posture without granting it
 * cross-tenant platform authority. The target lookup remains scoped to the
 * caller's organization, and dispatch retains its independent risk gates.
 *
 * The change flows into `deriveRequiresApproval` immediately on the next
 * capability card assembly — no cache invalidation needed (the capability
 * cards are assembled per-turn from D1).
 *
 * An `audit_events` row is written and awaited so the governance change is
 * reliably persisted to the audit trail. (Fire-and-forget dropped events under
 * concurrent writes — the Worker tore down before the promise resolved.) A
 * transient write failure is logged but does not roll back the already-applied
 * governance change.
 */
export const updateTediGovernanceProcedure = authedTedisOs.updateGovernance
	.use(AUTHZ.tedisWrite)
	.handler(async ({ input, context }) => {
		const tedi = await requireTediAccess(context, input.tediId);

		// Capture before-state for the audit trail.
		const before = tedi.governanceOverride ?? null;

		const override =
			input.requiresApproval === null
				? null
				: { requiresApproval: input.requiresApproval };

		const updated = await updateTedi(context.db, tedi.id, {
			governanceOverride: override,
		});
		invalidateKernelContextCache(
			context,
			tedi.organizationId,
			"tedi.governance_updated",
		);

		if (!updated) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to update tedi governance override",
			);
		}

		const newOverride = updated.governanceOverride ?? null;
		const effectiveRequiresApproval =
			typeof newOverride?.requiresApproval === "boolean"
				? newOverride.requiresApproval
				: true; // fail-safe: unknown → gated

		const { actorId, actorType } = auditActor(context);
		await emitAuditEvent(context.db, {
			organizationId: tedi.organizationId,
			actorId,
			actorType,
			action: "tedi.governance.updated",
			resourceType: "tedi",
			resourceId: tedi.id,
			metadata: {
				before,
				after: newOverride,
				requiresApproval: effectiveRequiresApproval,
				autonomy: effectiveRequiresApproval ? "gated" : "autonomous",
			},
		}).catch((err) => {
			console.error(
				"[Tedis] Failed to emit audit event for tedi.governance.updated",
				{ exception: safeExceptionTopology(err) },
			);
		});

		console.log(
			`[Tedis] Governance override set for ${tedi.name} (${tedi.id}): requiresApproval=${effectiveRequiresApproval}`,
		);

		return {
			tediId: tedi.id,
			slug: tedi.slug,
			governanceOverride: newOverride,
			requiresApproval: effectiveRequiresApproval,
			autonomy: (effectiveRequiresApproval ? "gated" : "autonomous") as
				| "gated"
				| "autonomous",
		};
	});
