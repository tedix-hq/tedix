/** Cognitive Runtime artifact input/output and artifact release review schemas. */

import * as z from "zod";
import { TediArtifactSchema } from "./cognitive-runtime";

export const RecordArtifactInputSchema = TediArtifactSchema.omit({
	id: true,
	createdAt: true,
}).extend({
	id: z.string().optional(),
	createdAt: z.string().optional(),
	/**
	 * Inline body to publish. When set, the server writes it to R2 (the tedi
	 * deliverable bucket) and derives `uri`/`sizeBytes` itself — making this a
	 * complete "publish deliverable" call so any caller (skill, tedi, cron) can
	 * produce an openable artifact in one shot, not just register a row.
	 */
	content: z.string().optional(),
	/**
	 * Encoding of `content`. `"utf8"` (default) writes the string as-is — for
	 * text formats (HTML, Markdown, JSON, CSV). `"base64"` decodes to raw bytes
	 * first — for binary formats (PDF, PNG, etc). Pair with an accurate
	 * `mimeType` (e.g. `application/pdf`) so the artifact serves correctly.
	 */
	contentEncoding: z.enum(["utf8", "base64"]).optional(),
	/**
	 * Bundle mode: publish a multi-file deliverable (an interactive dashboard,
	 * a small static site) instead of a single body. Mutually exclusive with
	 * `content`. Each file lands under the artifact's R2 prefix and is served
	 * at `GET /artifacts[/s]/:tediId/:artifactId/<path>`; the bare artifact URL
	 * serves `entrypoint` (default `index.html`). Reusing an artifact id is an
	 * exact replay only; changed bytes require a new artifact revision/id.
	 */
	files: z
		.array(
			z.object({
				path: z
					.string()
					.min(1)
					.max(512)
					.describe("Bundle-relative path, e.g. index.html or js/app.js"),
				content: z.string(),
				contentEncoding: z.enum(["utf8", "base64"]).optional(),
				mimeType: z.string().optional(),
			}),
		)
		.min(1)
		.max(100)
		.optional(),
	/** Bundle entry file served at the bare artifact URL. Default index.html. */
	entrypoint: z.string().optional(),
});
export type RecordArtifactInput = z.infer<typeof RecordArtifactInputSchema>;

export const GetArtifactInputSchema = z.object({
	tediId: z.string(),
	artifactId: z.string(),
});
export type GetArtifactInput = z.infer<typeof GetArtifactInputSchema>;

export const CreateArtifactShareLinkInputSchema = z.object({
	tediId: z.string(),
	artifactId: z.string(),
	/** Link lifetime; defaults to 1h, capped at 7d server-side. */
	ttlSeconds: z.number().int().positive().optional(),
});
export type CreateArtifactShareLinkInput = z.infer<
	typeof CreateArtifactShareLinkInputSchema
>;

export const CreateArtifactShareLinkOutputSchema = z.object({
	url: z.string(),
	expiresAt: z.string(),
	artifactId: z.string(),
});
export type CreateArtifactShareLinkOutput = z.infer<
	typeof CreateArtifactShareLinkOutputSchema
>;

export const ArtifactReleaseSourceStatusSchema = z.enum([
	"unknown_history",
	"known_current",
	"known_unverifiable",
	"unavailable",
]);

export const ArtifactReleasePreviewSchema = z.object({
	artifactId: z.string(),
	digest: z.string().regex(/^[a-f0-9]{64}$/),
	text: z.string().max(50 * 1024),
	mimeType: z.literal("text/plain; charset=utf-8"),
});

export const ArtifactReleaseReviewSchema = z.object({
	candidateId: z.string(),
	parentArtifactId: z.string(),
	parentContentDigest: z.string().regex(/^[a-f0-9]{64}$/),
	childArtifactId: z.string(),
	childContentDigest: z.string().regex(/^[a-f0-9]{64}$/),
	sourceStatus: ArtifactReleaseSourceStatusSchema,
	sourceNotice: z.string(),
	reviewability: z.enum(["reviewable", "unavailable"]),
	reviewHeadId: z.string(),
	activeApprovalId: z
		.string()
		.nullable()
		.describe("Null until approval or after the active approval is revoked."),
	recordedApprovalId: z
		.string()
		.nullable()
		.describe(
			"The current recorded approval head, retained for revocation even when its reviewer is no longer an active owner.",
		),
	releaseActive: z.boolean(),
	createdAt: z.string(),
	parentPreview: ArtifactReleasePreviewSchema.nullable().describe(
		"Null when the original private body is unavailable; revocation remains allowed.",
	),
	candidatePreview: ArtifactReleasePreviewSchema.nullable().describe(
		"Null when exact private bytes or current source checks are unavailable; revocation metadata remains visible.",
	),
});
export type ArtifactReleaseReview = z.infer<typeof ArtifactReleaseReviewSchema>;
export const ArtifactReleaseSourcePreviewSchema = z.object({
	parentArtifactId: z.string(),
	parentContentDigest: z.string().regex(/^[a-f0-9]{64}$/),
	sourceStatus: ArtifactReleaseSourceStatusSchema,
	sourceNotice: z.string(),
	parentPreview: ArtifactReleasePreviewSchema,
});
export type ArtifactReleaseSourcePreview = z.infer<
	typeof ArtifactReleaseSourcePreviewSchema
>;

export const CreateRedactedArtifactRevisionInputSchema = z.object({
	tediId: z.string().min(1),
	parentArtifactId: z.string().min(1),
	expectedParentDigest: z.string().regex(/^[a-f0-9]{64}$/),
	content: z
		.string()
		.min(1)
		.max(50 * 1024),
	idempotencyKey: z.string().min(1).max(200),
});
export const GetArtifactReleaseReviewInputSchema = z
	.object({
		tediId: z.string().min(1),
		candidateId: z
			.string()
			.min(1)
			.optional()
			.describe(
				"Existing immutable candidate target; mutually exclusive with sourceArtifactId.",
			),
		sourceArtifactId: z
			.string()
			.min(1)
			.optional()
			.describe(
				"Original private artifact target; mutually exclusive with candidateId.",
			),
	})
	.refine(
		(value) =>
			Number(Boolean(value.candidateId)) +
				Number(Boolean(value.sourceArtifactId)) ===
			1,
		{
			message: "Exactly one artifact release review target is required",
		},
	);
const ArtifactReleaseCandidateTargetSchema = z.object({
	tediId: z.string().min(1),
	candidateId: z.string().min(1),
});
export const ApproveArtifactReleaseInputSchema =
	ArtifactReleaseCandidateTargetSchema.extend({
		expectedReviewHeadId: z.string().min(1),
		childContentDigest: z.string().regex(/^[a-f0-9]{64}$/),
		acknowledgeIncompleteSourceHistory: z.literal(true),
		attestation: z.string().trim().min(1).max(1000),
	});
export const RevokeArtifactReleaseInputSchema =
	ArtifactReleaseCandidateTargetSchema.extend({
		expectedApprovalId: z.string().min(1),
		childContentDigest: z.string().regex(/^[a-f0-9]{64}$/),
		reason: z.string().trim().min(1).max(1000),
	});
export const ArtifactReleaseDecisionOutputSchema = z.object({
	review: ArtifactReleaseReviewSchema.nullable().describe(
		"Null after a revocation when private preview bytes are unavailable.",
	),
	decision: z.object({
		reviewId: z.string(),
		eventType: z.enum(["approved", "revoked"]),
		candidateId: z.string(),
		childContentDigest: z.string().regex(/^[a-f0-9]{64}$/),
	}),
});
