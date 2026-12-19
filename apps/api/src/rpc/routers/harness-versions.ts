import type { HarnessVersion } from "@tedix/api-contract/schemas/harness-version";
import { promoteHarnessVersion } from "@tedix/db/queries/harness-version/promotion";
import {
	demoteActiveHarnessVersions,
	recordHarnessVersion,
} from "@tedix/db/queries/harness-version/versions";
import {
	getActiveHarnessVersion,
	getHarnessVersionById,
	listHarnessVersions,
} from "../../services/harness-persistence";
import { createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { requireTediAccess } from "../tedi-access";
import { HARNESS_TEDI_ACCESS } from "./harness-access";
import {
	componentsEqual,
	diffHarnessComponents,
} from "./harness-component-diff";
import { authed } from "./harness-implementer";

/**
 * Next monotonic-int version string. The active version's `version` is parsed
 * as an int when possible; otherwise we fall back to counting from 1. Kept as
 * a string in the schema so semver callers are unaffected.
 */
function nextVersionString(current: string | null | undefined): string {
	if (!current) return "1";
	const n = Number.parseInt(current, 10);
	return Number.isFinite(n) ? String(n + 1) : "1";
}

export const ensureActiveHarnessVersionProcedure =
	authed.ensureActiveHarnessVersion
		.use(AUTHZ.tedisWrite)
		.handler(async ({ context, input }) => {
			const tedi = await requireTediAccess(
				context,
				input.tediId,
				HARNESS_TEDI_ACCESS,
			);
			if (input.orgId != null && input.orgId !== tedi.organizationId) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Harness version organization does not match this tedi",
				);
			}
			const orgId = tedi.organizationId;

			const active = await getActiveHarnessVersion(context.db, input.tediId);
			// The trace-safety policy in force is part of the version's identity:
			// a policy change must bump the version exactly like a component change.
			// `undefined` (caller did not supply one) preserves the active value so
			// older callers that never stamp a policy are not treated as a change.
			const traceSafetyPolicyId =
				input.traceSafetyPolicyId ?? active?.traceSafetyPolicyId ?? null;
			const traceSafetyPolicyChanged =
				input.traceSafetyPolicyId !== undefined &&
				(active?.traceSafetyPolicyId ?? null) !== traceSafetyPolicyId;
			// No-op when the active version already pins this exact component set AND
			// the same trace-safety policy.
			if (
				active &&
				componentsEqual(active.components, input.components) &&
				!traceSafetyPolicyChanged
			) {
				return { version: active, bumped: false };
			}

			const version: HarnessVersion = {
				id: crypto.randomUUID(),
				tediId: input.tediId,
				orgId,
				version: nextVersionString(active?.version),
				runtimeKind: input.runtimeKind ?? tedi.runtimeKind ?? undefined,
				components: input.components,
				parentVersionId: active?.id ?? null,
				reason:
					input.reason ??
					(active
						? traceSafetyPolicyChanged &&
							componentsEqual(active.components, input.components)
							? "trace-safety policy changed"
							: "harness components changed"
						: "initial baseline harness"),
				traceSafetyPolicyId,
				promotionStatus: "active",
				createdAt: new Date().toISOString(),
			};

			// Demote any previously-active version(s) for this tedi to promoted so
			// the active pointer is single-valued. Done before the insert so a
			// concurrent reader never sees two active rows for long.
			if (active) {
				await demoteActiveHarnessVersions(context.db, input.tediId);
			}

			await recordHarnessVersion(context.db, version);
			return { version, bumped: true };
		});

export const getActiveHarnessVersionProcedure = authed.getActiveHarnessVersion
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		await requireTediAccess(context, input.tediId, HARNESS_TEDI_ACCESS);
		const version = await getActiveHarnessVersion(context.db, input.tediId);
		return { version };
	});

export const listHarnessVersionsProcedure = authed.listHarnessVersions
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		await requireTediAccess(context, input.tediId, HARNESS_TEDI_ACCESS);
		const versions = await listHarnessVersions(context.db, {
			tediId: input.tediId,
			promotionStatus: input.promotionStatus,
			runtimeKind: input.runtimeKind,
			limit: input.limit,
		});
		return { versions };
	});

export const compareHarnessVersionsProcedure = authed.compareHarnessVersions
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		await requireTediAccess(context, input.tediId, HARNESS_TEDI_ACCESS);
		const candidate = await getHarnessVersionById(
			context.db,
			input.candidateHarnessVersionId,
		);
		if (!candidate || candidate.tediId !== input.tediId) {
			throw createError(ErrorCodes.NOT_FOUND, "Harness version not found");
		}
		const base = input.baseHarnessVersionId
			? await getHarnessVersionById(context.db, input.baseHarnessVersionId)
			: await getActiveHarnessVersion(context.db, input.tediId);
		if (input.baseHarnessVersionId && (!base || base.tediId !== input.tediId)) {
			throw createError(ErrorCodes.NOT_FOUND, "Base harness version not found");
		}
		const componentDiffs = diffHarnessComponents(
			base?.components ?? {},
			candidate.components,
		);
		return {
			base,
			candidate,
			componentDiffs,
			changed: componentDiffs.length > 0,
		};
	});

export const promoteHarnessVersionProcedure = authed.promoteHarnessVersion
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context, input }) => {
		// Resolve the version's tedi for access control (input carries only the
		// version id; promotion is org-scoped to that tedi). Use the db query
		// (not raw drizzle in the router) to avoid the peer-instance hazard.
		const version = await getHarnessVersionById(
			context.db,
			input.harnessVersionId,
		);
		if (!version) return { decision: null };
		await requireTediAccess(context, version.tediId, HARNESS_TEDI_ACCESS);
		const decision = await promoteHarnessVersion(
			context.db,
			input.harnessVersionId,
		);
		return { decision };
	});
