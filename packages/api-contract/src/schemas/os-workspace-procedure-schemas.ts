import * as z from "zod";
import { OsBlueprintPreflightSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";

const revisionConflictData = z.object({
	expectedRevision: z.number().int(),
	currentRevision: z
		.number()
		.int()
		.nullable()
		.describe(
			"Latest persisted revision at conflict time; null when no revision exists yet",
		),
});

export const revisionConflictErrors = {
	CONFLICT: {
		message: "Revision conflict",
		data: revisionConflictData
			.optional()
			.describe(
				"Present when an expectedRevision compare-and-swap lost against a concurrent revision write",
			),
	},
} as const;

export const outputReviseConflictErrors = {
	CONFLICT: {
		...revisionConflictErrors.CONFLICT,
		data: revisionConflictData
			.extend({
				expectedRevision: revisionConflictData.shape.expectedRevision
					.nullable()
					.describe(
						"Null when the expected revision ID cannot be resolved for this output",
					),
			})
			.optional()
			.describe(
				"Present when the expected revision no longer matches the output",
			),
	},
} as const;

export const listLimitSchema = z.coerce
	.number()
	.int()
	.min(1)
	.max(200)
	.default(50);

export const workspaceIdInput = z.object({ workspaceId: z.string().uuid() });
export const blueprintIdInput = z.object({ blueprintId: z.string().uuid() });
export const outputIdInput = z.object({ outputId: z.string().uuid() });
export const gadgetIdInput = workspaceIdInput.extend({
	gadgetId: z.string().uuid(),
});

export const nameSchema = z.string().trim().min(1).max(120);
export const descriptionSchema = z
	.string()
	.max(2000)
	.optional()
	.describe("Optional operator-facing summary; stored null when omitted");

/**
 * Instantiation refuses when a DEFINITIONAL dependency (a pinned skill, policy
 * pack, model/runtime constraint, layout, or output declaration) cannot resolve
 * to its exact pin in the caller's organization. The error carries the whole
 * preflight envelope so the caller sees which pin failed and why, without a
 * second round trip.
 */
export const preflightBlockedErrors = {
	UNPROCESSABLE_CONTENT: {
		message: "Blueprint dependency preflight blocked instantiation",
		data: z
			.object({ preflight: OsBlueprintPreflightSchema })
			.optional()
			.describe(
				"Present when a pinned dependency failed to resolve; nothing was created",
			),
	},
} as const;
