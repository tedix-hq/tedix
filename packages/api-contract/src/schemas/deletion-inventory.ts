import * as z from "zod";

export const DeletionInventoryOperationIdSchema = z
	.uuid()
	.describe(
		"Reuse this ID to retry failed reads. Use a new ID for a fresh inventory.",
	);

const DeletionInventoryOwnerSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("organization"), organizationId: z.string() }),
	z.object({
		kind: z.literal("tedi"),
		organizationId: z.string(),
		tediId: z.string(),
	}),
]);

const DeletionInventorySourceSchema = z.enum([
	"workspaces",
	"tedi-storage",
	"logs-db",
	"kv",
	"organization-r2",
	"dependents",
]);

const DeletionInventoryTargetSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("workspace-do"), workspaceId: z.string() }),
	z.object({
		kind: z.literal("agent-tedi-do"),
		tediId: z.string(),
		instanceName: z.string(),
	}),
	z.object({
		kind: z.literal("agent-memory"),
		tediId: z.string().optional(),
		profileName: z.string(),
	}),
	z.object({
		kind: z.literal("logs-partition"),
		partitionId: z.string(),
		owner: DeletionInventoryOwnerSchema,
	}),
	z.object({
		kind: z.literal("r2-prefix"),
		binding: z.enum(["R2_BUCKET", "TEDI_R2_BUCKET", "TEDI_STORAGE"]),
		prefix: z.string(),
		tediId: z.string().optional(),
	}),
	z.object({
		kind: z.literal("identity-routing-kv"),
		organizationId: z.string(),
	}),
	z.object({
		kind: z.literal("dependent"),
		key: z.string(),
		blocksArchive: z.boolean(),
	}),
]);

const DeletionInventoryIssueSchema = z.object({
	target: z.string(),
	reason: z.string(),
});

const DeletionInventorySourceResultSchema = z.object({
	source: DeletionInventorySourceSchema,
	status: z.enum(["recorded", "retryable"]),
	targets: z.array(DeletionInventoryTargetSchema),
	unresolved: z.array(DeletionInventoryIssueSchema),
});

export const DeletionInventoryResultSchema = z
	.object({
		version: z.literal(1),
		operationId: DeletionInventoryOperationIdSchema,
		owner: DeletionInventoryOwnerSchema,
		status: z.enum(["recorded", "partial"]),
		sources: z.array(DeletionInventorySourceResultSchema),
	})
	.describe(
		"Inventory tombstone and owner selectors. Carries no authority or instructions to delete.",
	);

export type DeletionInventoryOwner = z.infer<
	typeof DeletionInventoryOwnerSchema
>;
export type DeletionInventorySource = z.infer<
	typeof DeletionInventorySourceSchema
>;
export type DeletionInventorySourceResult = z.infer<
	typeof DeletionInventorySourceResultSchema
>;
export type DeletionInventoryTarget = z.infer<
	typeof DeletionInventoryTargetSchema
>;

export const OrganizationStoragePurgeInputSchema = z
	.object({
		organizationId: z.string().min(1),
		confirmOrganizationId: z.string().min(1),
	})
	.refine(
		(value) => value.organizationId === value.confirmOrganizationId,
		"Confirm the exact organization ID",
	);

export const OrganizationStoragePurgeResultSchema = z.object({
	operationId: z.uuid(),
	receipts: z.array(
		z.object({
			organizationId: z.string(),
			source: z.enum(["agent-memory", "r2", "logs-db", "kv", "workspace-do"]),
			target: z.string(),
			completedAt: z.string(),
		}),
	),
	unresolved: z.array(DeletionInventoryIssueSchema),
});
