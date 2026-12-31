/**
 * Common Zod Schemas for oRPC Contracts
 * Shared validation schemas used across all API contracts
 *
 * This file contains foundational schemas used by other schema modules.
 * Import order matters - other schemas may depend on these.
 */

import * as z from "zod";

// =============================================================================
// ENUM SCHEMAS (used by layout and other schemas)
// =============================================================================

/**
 * Badge variant schema
 * Matches @tedix/db BadgeVariant type
 */
export const BadgeVariantSchema = z.enum([
	"default",
	"secondary",
	"destructive",
	"success",
	"warning",
	"outline",
]);
export type BadgeVariant = z.infer<typeof BadgeVariantSchema>;

/**
 * Stock status schema
 * Matches @tedix/db StockStatus type
 */
export const StockStatusSchema = z.enum([
	"in_stock",
	"out_of_stock",
	"limited",
	"preorder",
	"unknown",
]);
export type StockStatus = z.infer<typeof StockStatusSchema>;

// =============================================================================
// PAGINATION SCHEMAS
// =============================================================================

/**
 * Boolean query-string flag: accepts a boolean or the strings "true"/"false".
 */
export const QueryBooleanSchema = z.union([
	z.boolean(),
	z.enum(["true", "false"]).transform((v) => v === "true"),
]);

/**
 * Pagination input parameters
 * Standard pagination for list endpoints
 */
export const PaginationSchema = z.strictObject({
	limit: z.coerce.number().int().min(1).max(100).default(50),
	offset: z.coerce.number().int().min(0).default(0),
});

/**
 * Pagination metadata for responses
 */
export const PaginationMetaSchema = z.object({
	limit: z.number(),
	offset: z.number(),
	total: z.number(),
	hasMore: z.boolean(),
});

/**
 * Generic paginated response schema factory
 * Creates a paginated response schema for any data type
 *
 * @example
 * const PaginatedAppsSchema = createPaginatedResponseSchema(AppSchema);
 */
export function createPaginatedResponseSchema<T extends z.ZodTypeAny>(
	itemSchema: T,
) {
	return z.object({
		data: z.array(itemSchema),
		pagination: PaginationMetaSchema,
	});
}

// =============================================================================
// ID PARAMETER SCHEMAS
// =============================================================================

/**
 * Generic UUID parameter
 */
export const UuidParamSchema = z.object({
	id: z.uuid("Invalid ID format"),
});

/**
 * Owner override for archive, retire and delete calls: every dependent that
 * would stop working must be named by the key the refusal lists. Same shape as
 * the skill used-by acknowledgement.
 */
/** One row per key from the same caller, so a lost answer cannot make two. */
export function idempotencyKeySchema(noun: string) {
	return z
		.string()
		.trim()
		.min(1)
		.max(200)
		.optional()
		.describe(
			`One ${noun} per key from the same caller. Send the same key again when the answer was lost: the ${noun} already saved comes back and nothing new is created. Use a new key for a different ${noun}.`,
		);
}

export const AcknowledgeDependentsSchema = z
	.array(z.string().min(1).max(300))
	.max(50)
	.optional()
	.describe(
		"Only when archiving or retiring a row that is in use: the key of every dependent that will stop working, exactly as the refusal lists them.",
	);

/**
 * App ID path parameter
 */
export const AppIdParamSchema = z.object({
	appId: z.uuid("App ID must be a valid UUID"),
});

/**
 * App ID or slug parameter — accepts either a UUID or a human-readable slug.
 * Used by MCP tools so tedis can reference apps by name or ID interchangeably.
 */
export const AppIdOrSlugParamSchema = z.object({
	appIdOrSlug: z
		.string()
		.min(1, "App ID or slug is required")
		.describe("App UUID or slug (e.g. '4d156152-...' or 'cloudflare')"),
});

/**
 * Organization ID path parameter
 */
export const OrgIdParamSchema = z.object({
	organizationId: z.uuid("Organization ID must be a valid UUID"),
});

/**
 * Member ID path parameter
 */
export const MemberIdParamSchema = z.object({
	memberId: z.uuid("Member ID must be a valid UUID"),
});

// =============================================================================
// SLUG SCHEMAS
// =============================================================================

/**
 * Generic slug parameter
 */
export const SlugParamSchema = z.object({
	slug: z.string().min(1).max(100),
});

// =============================================================================
// COMMON RESPONSE SCHEMAS
// =============================================================================

/**
 * Generic success response
 */
export const SuccessResponseSchema = z.object({
	success: z.literal(true),
	message: z.string().optional(),
});

// =============================================================================
// JSON VALUE SCHEMAS
// =============================================================================

/**
 * Recursive JSON value type
 * Represents any valid JSON value
 */
export type JsonValue =
	| string
	| number
	| boolean
	| null
	| JsonValue[]
	| { [key: string]: JsonValue };

/**
 * Recursive JSON value schema
 * Validates any valid JSON value structure
 */
export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
	z.union([
		z.string(),
		z.number(),
		z.boolean(),
		z.null(),
		z.array(JsonValueSchema),
		z.record(z.string(), JsonValueSchema),
	]),
);

/** Cloudflare Workflows accepts only ASCII letters, digits, hyphens, and underscores. */
export const WorkflowEventTypeSchema = z
	.string()
	.trim()
	.min(1)
	.max(100)
	.regex(
		/^[A-Za-z0-9_-]+$/,
		"Workflow event types may contain only letters, digits, hyphens, and underscores",
	);

/** Lowercase sha-256 hex digest. */
export const Sha256HexSchema = z
	.string()
	.regex(/^[0-9a-f]{64}$/, "expected a lowercase sha-256 hex digest");
