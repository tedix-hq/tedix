import * as z from "zod";
import { JsonValueSchema } from "./common";
import { OsCreatedByKindSchema } from "@tedix/api-contract/schemas/os-collaboration";

/** Lifecycle of a non-secret external resource reference attached to a Workspace. */
export const OsWorkspaceResourceStatusSchema = z.enum(["active", "removed"]);

export const OsWorkspaceResourceAvailabilitySchema = z
	.object({
		status: z.enum([
			"available",
			"missing_connection",
			"expired_connection",
			"check_failed",
			"not_executable",
		]),
		reason: z
			.string()
			.max(300)
			.nullable()
			.describe(
				"Null when available; otherwise a secret-free operator explanation for the blocked state",
			),
		checkedAt: z.string(),
	})
	.strict()
	.describe(
		"Secret-free, point-in-time projection of the canonical MCP connection backing this reference",
	);

const OsWorkspaceResourceMetadataKeySchema = z
	.string()
	.max(200)
	.refine(
		(key) => !/(?:token|secret|password|api[_-]?key|credential)/i.test(key),
		"Workspace resource metadata cannot contain credential-like fields",
	);

/**
 * One concrete provider object selected for a Workspace.
 *
 * This is deliberately a reference, never a credential container. The MCP
 * connection/token vault remains authoritative for authorization and secrets;
 * this record only names which external object is relevant to the Workspace.
 */
export const OsWorkspaceResourceSchema = z
	.object({
		id: z.string().uuid(),
		organizationId: z.string(),
		workspaceId: z.string().uuid(),
		slot: z
			.string()
			.trim()
			.min(1)
			.max(120)
			.nullable()
			.describe(
				"Named resource slot, unique within the Workspace; null when unassigned",
			),
		providerId: z.string().trim().min(1).max(160),
		connectionScope: z.enum(["tenant", "user"]),
		personalOwnerUserId: z.string().min(1).nullable().default(null),
		connectionInstanceId: z.string().uuid().nullable().default(null),
		providerAccess: z
			.object({ canRead: z.boolean(), canWrite: z.boolean() })
			.strict()
			.nullable()
			.default(null),
		requiredScopes: z
			.array(z.string().trim().min(1).max(300))
			.max(50)
			.default([]),
		resourceType: z.string().trim().min(1).max(160),
		providerResourceId: z.string().trim().min(1).max(1000),
		name: z.string().trim().min(1).max(200),
		metadata: z
			.record(OsWorkspaceResourceMetadataKeySchema, JsonValueSchema)
			.default({})
			.describe(
				"Bounded display/discovery metadata only; credentials and provider secrets are forbidden",
			),
		status: OsWorkspaceResourceStatusSchema,
		availability: OsWorkspaceResourceAvailabilitySchema.optional().describe(
			"Present when canonical connection availability has been checked for this response; omitted from unenriched resource references, including blueprint materialization results",
		),
		createdByKind: OsCreatedByKindSchema,
		createdById: z.string(),
		createdAt: z.string(),
		updatedAt: z.string(),
		removedAt: z
			.string()
			.nullable()
			.describe("Null while active; set when removal revoked Workspace use"),
	})
	.strict();
export type OsWorkspaceResource = z.infer<typeof OsWorkspaceResourceSchema>;

export const OsWorkspaceDriveFileSchema = z.object({
	id: z.string(),
	name: z.string(),
	mimeType: z.string(),
	modifiedTime: z.string().nullable(),
	version: z.string().nullable(),
});
export const OsWorkspaceDriveReadSchema = z.object({
	resourceId: z.uuid(),
	file: OsWorkspaceDriveFileSchema,
	contentMimeType: z.string(),
	encoding: z.literal("base64"),
	data: z.string(),
	byteOffset: z.number().int().nonnegative(),
	byteLength: z.number().int().nonnegative(),
	nextByteOffset: z.number().int().nonnegative().nullable(),
});
export type OsWorkspaceDriveRead = z.infer<typeof OsWorkspaceDriveReadSchema>;

export const OsWorkspaceDriveListInputSchema = z.strictObject({
	resourceId: z.uuid(),
	pageToken: z.string().max(2048).optional(),
	limit: z.number().int().min(1).max(50).default(25),
});
export const OsWorkspaceDriveFileInputSchema = z.object({
	resourceId: z.uuid(),
	fileId: z
		.string()
		.regex(/^[A-Za-z0-9_-]{1,255}$/)
		.optional(),
	byteOffset: z
		.number()
		.int()
		.min(0)
		.max(Number.MAX_SAFE_INTEGER - 8193)
		.default(0),
	byteLimit: z.number().int().min(1).max(8192).default(8192),
	expectedVersion: z.string().min(1).max(200).optional(),
	exportMimeType: z.string().max(200).optional(),
});
export const OsWorkspaceDriveListResultSchema = z.object({
	items: z.array(OsWorkspaceDriveFileSchema),
	nextPageToken: z.string().nullable(),
});
export const WorkspaceChatDriveInputSchema = z.strictObject({
	organizationId: z.string().min(1),
	workspaceId: z.uuid(),
	userId: z.string().min(1),
	request: z.discriminatedUnion("operation", [
		z.strictObject({
			operation: z.literal("list"),
			args: OsWorkspaceDriveListInputSchema,
		}),
		z.strictObject({
			operation: z.literal("read"),
			args: OsWorkspaceDriveFileInputSchema.strict(),
		}),
	]),
});

export type WorkspaceChatDriveInput = z.input<
	typeof WorkspaceChatDriveInputSchema
>;
export type WorkspaceChatDriveResult =
	| {
			status: "listed";
			result: z.infer<typeof OsWorkspaceDriveListResultSchema>;
	  }
	| { status: "read"; result: OsWorkspaceDriveRead }
	| { status: "refused"; message: string };

/** Page-bounded text read from an exact Workspace-bound provider PDF. */
export const OsWorkspacePdfReadSchema = z.object({
	resourceId: z.string().uuid(),
	providerResourceId: z.string(),
	fileName: z.string(),
	mimeType: z.literal("application/pdf"),
	modifiedTime: z
		.string()
		.nullable()
		.describe("Null when Google Drive did not return a modification time."),
	version: z
		.string()
		.nullable()
		.describe("Null when Google Drive did not return a revision number."),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
	sizeBytes: z.number().int().nonnegative(),
	totalPages: z.number().int().positive(),
	pages: z.array(
		z.object({
			page: z.number().int().positive(),
			text: z.string(),
			truncated: z.boolean(),
			nextCharOffset: z
				.number()
				.int()
				.nonnegative()
				.nullable()
				.describe("Null when the entire page window has been returned."),
		}),
	),
	hasMorePages: z.boolean(),
});
export type OsWorkspacePdfRead = z.infer<typeof OsWorkspacePdfReadSchema>;

/** Input used after provider discovery selects one concrete external object. */
export const OsWorkspaceResourceSelectionSchema = z
	.object({
		providerId: z.string().trim().min(1).max(160),
		connectionScope: z.enum(["tenant", "user"]),
		connectionInstanceId: z.string().uuid().optional(),
		providerAccess: z
			.object({ canRead: z.literal(true), canWrite: z.boolean() })
			.strict()
			.optional()
			.describe(
				"Drive access choice. Omit for read-only. This never grants provider scopes or bypasses write approval.",
			),
		requiredScopes: z
			.array(z.string().trim().min(1).max(300))
			.max(50)
			.default([]),
		resourceType: z.string().trim().min(1).max(160),
		providerResourceId: z.string().trim().min(1).max(1000),
		name: z.string().trim().min(1).max(200),
		metadata: z
			.record(OsWorkspaceResourceMetadataKeySchema, JsonValueSchema)
			.default({}),
	})
	.strict()
	.refine(
		(value) =>
			value.connectionScope !== "user" || Boolean(value.connectionInstanceId),
		{
			message: "Select the exact personal account",
			path: ["connectionInstanceId"],
		},
	);
export type OsWorkspaceResourceSelection = z.infer<
	typeof OsWorkspaceResourceSelectionSchema
>;

export const OsWorkspaceResourceSlotSchema = z
	.string()
	.trim()
	.min(1)
	.max(120)
	.regex(/^[a-z][a-z0-9_]*$/, "Resource slots use lower snake_case");

export const OsBlueprintResourceRequirementSchema = z
	.object({
		slot: OsWorkspaceResourceSlotSchema,
		providerId: z.string().trim().min(1).max(160),
		tokenScope: z.enum(["tenant", "user", "either"]).default("either"),
		scopes: z.array(z.string().trim().min(1).max(300)).max(50).default([]),
		resourceType: z.string().trim().min(1).max(160),
		label: z.string().trim().min(1).max(200),
	})
	.strict();

export const OsBlueprintResourceBindingSchema = z
	.object({
		slot: OsWorkspaceResourceSlotSchema,
		selection: OsWorkspaceResourceSelectionSchema,
	})
	.strict();
export type OsBlueprintResourceBinding = z.infer<
	typeof OsBlueprintResourceBindingSchema
>;

export const OsAppStarterSlotSchema = OsBlueprintResourceRequirementSchema.pick(
	{
		slot: true,
		label: true,
	},
).extend({ resourceType: z.enum(["output", "project"]) });
export type OsAppStarterSlot = z.infer<typeof OsAppStarterSlotSchema>;

export const OsGadgetResourceGrantSchema = z
	.object({
		slot: OsWorkspaceResourceSlotSchema,
		operations: z
			.array(z.string().trim().min(1).max(160))
			.min(1)
			.max(50)
			.refine((values) => new Set(values).size === values.length, {
				message: "Resource grant operations must be unique",
			}),
	})
	.strict();

export const OsGadgetContextEnvelopeSchema = z
	.object({
		version: z.literal(1),
		organizationId: z.string(),
		workspace: z
			.object({ id: z.string().uuid(), name: z.string().max(200) })
			.strict(),
		gadget: z
			.object({
				id: z.string().uuid(),
				name: z.string().max(200),
				revisionId: z.string().uuid(),
				revision: z.number().int().positive(),
			})
			.strict(),
		resources: z
			.array(
				z
					.object({
						slot: OsWorkspaceResourceSlotSchema,
						providerId: z.string().max(160),
						resourceType: z.string().max(160),
						providerResourceId: z.string().max(1000),
						name: z.string().max(200),
						operations: z.array(z.string().max(160)).max(50),
					})
					.strict(),
			)
			.max(25),
	})
	.strict()
	.describe(
		"Host-assembled, secret-free context passed to one app run; it contains only the current organization/workspace identity and resources explicitly granted by the pinned manifest",
	);
export type OsGadgetContextEnvelope = z.infer<
	typeof OsGadgetContextEnvelopeSchema
>;
