import * as z from "zod";
import {
	JsonRecordSchema,
	WorkPrincipalTypeSchema,
} from "@tedix/api-contract/schemas/work-item-fields";

/** Open adapter key: commit, document, receipt, deployment, citation bundle, etc. */
export const WorkEvidenceKindSchema = z
	.string()
	.trim()
	.min(1)
	.max(100)
	.regex(/^[a-z][a-z0-9_]*$/);

const RAW_TEDI_DELIVERABLE_R2_URI =
	/^r2:\/\/[^/]+\/[^/]+\/artifacts\/deliverable(?:\/|$)/i;

/**
 * R2 is an implementation detail, not a portable artifact locator. A reviewer
 * can resolve a canonical `artifact://<id>` URI through the organization-bound
 * artifact ledger, while a raw deliverable object path has no artifact id and
 * cannot be independently inspected safely.
 */
export const WorkEvidenceUriSchema = z
	.string()
	.trim()
	.min(1)
	.max(2_000)
	.refine((uri) => !RAW_TEDI_DELIVERABLE_R2_URI.test(uri), {
		message:
			"Tedi deliverable R2 paths are not valid Work evidence locators; submit the canonical artifact://<artifact-id> URI instead",
	});

export const WorkEvidenceDispositionSchema = z.enum([
	"pending",
	"accepted",
	"rejected",
	"superseded",
]);

export const WorkEvidenceSchema = z.object({
	id: z.uuid(),
	orgId: z.uuid(),
	workItemId: z.uuid(),
	attemptId: z.uuid().nullable(),
	claimKey: z.string().min(1).max(120),
	kind: WorkEvidenceKindSchema,
	uri: z.string().min(1).max(2_000),
	digest: z.string().max(300).nullable(),
	mediaType: z.string().max(200).nullable(),
	label: z.string().max(500).nullable(),
	disposition: WorkEvidenceDispositionSchema,
	submittedByType: WorkPrincipalTypeSchema,
	submittedById: z.string().min(1).max(300),
	submittedBySessionId: z
		.string()
		.max(300)
		.nullable()
		.describe(
			"Nullable when the submitting principal has no explicit session identity.",
		),
	submittedAt: z.iso.datetime(),
	reviewedByType: WorkPrincipalTypeSchema.nullable(),
	reviewedById: z.string().max(300).nullable(),
	reviewedBySessionId: z
		.string()
		.max(300)
		.nullable()
		.describe(
			"Nullable until review, or when the reviewer has no explicit session identity.",
		),
	reviewedAt: z.iso.datetime().nullable(),
	reviewReason: z.string().max(10_000).nullable(),
	version: z.number().int().positive(),
	metadata: JsonRecordSchema,
});

export const WorkEvidenceReferenceSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("artifact"),
		status: z.enum([
			"available",
			"unavailable",
			"unverified_legacy",
			"ambiguous",
		]),
		canonicalUri: z
			.string()
			.nullable()
			.describe(
				"Null when no unambiguous governed artifact identity resolved.",
			),
		artifactId: z
			.string()
			.nullable()
			.describe(
				"Null when the opaque artifact identity is missing or ambiguous.",
			),
		digest: z
			.string()
			.nullable()
			.describe(
				"Null when immutable artifact bytes or a canonical bundle manifest are not verified.",
			),
		mediaType: z
			.string()
			.nullable()
			.describe("Null when no governed artifact representation resolved."),
		reason: z
			.string()
			.nullable()
			.describe(
				"Null when access is available; otherwise the fail-closed resolution reason.",
			),
		bundleDigestKind: z
			.enum(["bytes", "manifest"])
			.nullable()
			.describe(
				"Null for unavailable or legacy artifacts; manifest distinguishes bundle identity from entry bytes.",
			),
	}),
	z.object({
		kind: z.literal("output_revision"),
		status: z.enum(["available", "unavailable"]),
		canonicalUri: z
			.string()
			.nullable()
			.describe("Null when the exact output revision no longer resolves."),
		outputId: z
			.uuid()
			.nullable()
			.describe("Null when the owning output does not resolve in the tenant."),
		revisionId: z
			.uuid()
			.nullable()
			.describe("Null when the exact immutable revision does not resolve."),
		digest: z
			.string()
			.nullable()
			.describe(
				"Null when exact revision content is unavailable for server hashing.",
			),
		mediaType: z
			.string()
			.nullable()
			.describe("Null when no exact output representation resolved."),
		reason: z
			.string()
			.nullable()
			.describe(
				"Null when current source access is available; otherwise the fail-closed reason.",
			),
	}),
	z.object({
		kind: z.literal("external_https"),
		status: z.literal("unverified"),
		href: z.url(),
		digest: z.null(),
		reason: z.literal("unverified_external"),
	}),
	z.object({
		kind: z.literal("unsupported"),
		status: z.literal("unavailable"),
		digest: z.null(),
		reason: z.string(),
	}),
]);

export const ResolvedWorkEvidenceSchema = WorkEvidenceSchema.extend({
	reference: WorkEvidenceReferenceSchema,
});

export const WorkEvidencePreviewSchema = z.discriminatedUnion("status", [
	z.object({
		status: z.literal("available"),
		canonicalUri: z.string(),
		mediaType: z.string(),
		digest: z.string(),
		text: z.string().max(51_200),
		imageDataUrl: z
			.string()
			.max(700_000)
			.regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/)
			.optional(),
		truncated: z.boolean(),
	}),
	z.object({
		status: z.literal("unavailable"),
		reason: z.string(),
	}),
	z.object({
		status: z.literal("external"),
		href: z.url(),
		trust: z.literal("unverified_external"),
	}),
]);
