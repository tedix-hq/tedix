import * as z from "zod";

/**
 * A preview declared under an active workstation lease. The declaration is
 * persisted on the declaring session's metadata and is the only authority the
 * open path serves: an undeclared port, an expired or revoked declaration, a
 * terminal lease, or a mismatched workstation all refuse before the fetch.
 */
export const WorkstationPreviewDeclarationSchema = z.object({
	id: z.string().min(1).max(200),
	mode: z.literal("computer_port"),
	port: z.number().int().min(1024).max(65535),
	path: z.string().min(1).max(2_000),
	declaredAt: z.string(),
	expiresAt: z.string(),
	revokedAt: z.string().nullable().default(null),
	leaseId: z.string(),
	workstationId: z.string(),
	sessionId: z.string(),
	attemptId: z.string().nullable().default(null),
	workItemId: z.string().nullable().default(null),
	bodyGenerationId: z.string().optional(),
});
export type WorkstationPreviewDeclaration = z.infer<
	typeof WorkstationPreviewDeclarationSchema
>;

/** Bounded single-capture ceiling for one opened preview body. */
export const WORKSTATION_PREVIEW_MAX_BODY_BYTES = 700_000;

/**
 * One bounded fetch of a declared preview, opened through the lease-bound
 * workstation path. The body is a single base64 capture capped at
 * WORKSTATION_PREVIEW_MAX_BODY_BYTES — it is evidence material, not a device
 * stream.
 */
export const WorkstationPreviewOpenResultSchema = z.object({
	preview: WorkstationPreviewDeclarationSchema,
	status: z.number().int(),
	contentType: z.string().nullable(),
	bodyBase64: z.string(),
	truncated: z.boolean(),
	fetchedAt: z.string(),
});
export type WorkstationPreviewOpenResult = z.infer<
	typeof WorkstationPreviewOpenResultSchema
>;

export const OpenAttemptWorkstationPreviewResultSchema =
	WorkstationPreviewOpenResultSchema.extend({
		evidence: z
			.object({
				id: z.string(),
				claimKey: z.string(),
				kind: z.string(),
				uri: z.string(),
				label: z.string().nullable(),
			})
			.nullable(),
	});
export type OpenAttemptWorkstationPreviewResult = z.infer<
	typeof OpenAttemptWorkstationPreviewResultSchema
>;

export const RevokeAttemptWorkstationPreviewResultSchema = z.object({
	preview: WorkstationPreviewDeclarationSchema,
});
export type RevokeAttemptWorkstationPreviewResult = z.infer<
	typeof RevokeAttemptWorkstationPreviewResultSchema
>;

export const OpenAttemptWorkstationPreviewInputSchema = z.object({
	id: z.uuid(),
	attemptId: z.uuid(),
	previewId: z
		.string()
		.min(1)
		.max(200)
		.optional()
		.describe(
			"Selects the declared preview; required when more than one is declared. `port` selects by port instead.",
		),
	port: z.number().int().min(1024).max(65_535).optional(),
	path: z
		.string()
		.min(1)
		.max(2_000)
		.optional()
		.describe(
			"Request path fetched on the declared port; defaults to the declared path.",
		),
	annotation: z
		.string()
		.min(1)
		.max(2_000)
		.optional()
		.describe(
			"When present, the opened capture is attached to the Work Item as annotation evidence with this label.",
		),
});

export const RevokeAttemptWorkstationPreviewInputSchema = z.object({
	id: z.uuid(),
	attemptId: z.uuid(),
	previewId: z.string().min(1).max(200),
});
