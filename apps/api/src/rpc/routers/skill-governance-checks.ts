/** Shared governance checks for skill mutations and lifecycle changes. */

import { updateSkillEntry } from "@tedix/db/queries/cognitive/skill-crud";
import { invalidateSkillCaches } from "../../services/skill-cache-invalidation";
import { getPolicyPackById } from "@tedix/db/queries/control-plane/definitions";
import { SkillLifecycleTransitionError } from "@tedix/db/queries/skill-lifecycle-rules";
import { SkillPaceLayerOverrideError } from "@tedix/db/queries/skill-pace-layer";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import type { SkillEntry, SkillPaceLayer } from "@tedix/db/schema/cognitive";
import { resolvePaceLayerPolicy } from "@tedix/db/schema/control-plane";
import {
	type BaseContext,
	createError,
	createErrorWithData,
	ErrorCodes,
} from "../orpc";
import { isLifecycleOverrideAuthority } from "./cognitive-shared";

export function requireLifecycleOverrideAuthority(context: BaseContext): void {
	if (!isLifecycleOverrideAuthority(context)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"force lifecycle override requires a signed-in human or an operator API key; agent-authenticated callers cannot bypass execute-to-promote gating",
		);
	}
}

/** Effective pace layer: the required stored classification. */
export function effectiveSkillPaceLayer(
	entry: Pick<SkillEntry, "paceLayer">,
): SkillPaceLayer {
	return entry.paceLayer;
}

/**
 * True when an improve payload mutates the skill's substance — its content,
 * supporting files (incl. `scripts/workflow.ts`), input schema, or export
 * format — as opposed to metadata-only edits (tags, summary, visibility…).
 * This is the mutation class the record-layer approval gate covers.
 */
export function isSkillContentMutation(input: {
	content?: unknown;
	files?: unknown;
	inputSchema?: unknown;
	agentSkillsFormat?: unknown;
}): boolean {
	return (
		input.content !== undefined ||
		input.files !== undefined ||
		input.inputSchema !== undefined ||
		input.agentSkillsFormat !== undefined
	);
}

/**
 * Resolve the record layer's approvalRequired knob from the owning tedi's
 * policy pack (`paceLayerPolicy`), falling back to the platform default
 * (true). Org-level skills have no tedi and use the default directly.
 */
export async function recordLayerApprovalRequired(
	context: BaseContext,
	entry: Pick<SkillEntry, "tediId">,
): Promise<boolean> {
	let definition: Parameters<typeof resolvePaceLayerPolicy>[0];
	if (entry.tediId) {
		const tedi = await getTediById(context.db, entry.tediId);
		if (tedi?.policyPackId) {
			const pack = await getPolicyPackById(context.db, tedi.policyPackId);
			definition = pack?.definition ?? undefined;
		}
	}
	return resolvePaceLayerPolicy(definition).record.approvalRequired;
}

/**
 * updateSkillEntry with the db-layer execute-to-promote gate surfaced as a
 * typed BAD_REQUEST instead of a 500.
 */
export async function updateSkillEntryGated(
	context: BaseContext,
	id: string,
	patch: Parameters<typeof updateSkillEntry>[2],
	options?: Parameters<typeof updateSkillEntry>[3],
): Promise<void> {
	try {
		await updateSkillEntry(context.db, id, patch, options);
		if (context.organizationId)
			invalidateSkillCaches(context, context.organizationId, "skill.updated");
	} catch (error) {
		if (
			options?.expectedRevision !== undefined &&
			error instanceof SkillLifecycleTransitionError &&
			error.details.rule === "concurrent_change"
		) {
			throw createError(ErrorCodes.CONFLICT, error.message);
		}
		if (
			error instanceof SkillLifecycleTransitionError ||
			error instanceof SkillPaceLayerOverrideError
		) {
			throw createErrorWithData(ErrorCodes.BAD_REQUEST, error.message, {
				code: error.code,
				...error.details,
			});
		}
		throw error;
	}
}
