import * as z from "zod";

const transferOperationId = z.string().regex(/^[0-9A-Za-z_-]{1,64}$/);

const transferApprovalId = z.string().min(1).max(64);

const transferDigest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

const portableId = z
	.string()
	.min(1)
	.max(1024)
	.regex(/^[\x21-\x7e]+$/);

const importDecisions = z.strictObject({
	principalMappings: z.record(portableId, portableId.nullable()).optional(),
	siteTitle: z.enum(["package", "target"]).optional(),
	siteTagline: z.enum(["package", "target"]).optional(),
});

const bridgeInput = z.object({
	sourceSlug: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
	targetSlug: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
	exportOperationId: transferOperationId,
});

export const CMS_PROXY_SITE_TRANSFER_SCHEMAS = {
	site_transfer_prepare_export: {
		input: bridgeInput,
	},
	site_transfer_create_import: {
		input: bridgeInput.extend({
			importOperationId: transferOperationId.optional(),
			limit: z.number().int().min(1).max(2).optional(),
			cursor: z.string().min(1).max(2048).optional(),
		}),
	},
	site_transfer_capabilities: {
		input: z.object({}),
	},
	site_export_start: {
		input: z.object({
			comments: z.boolean().optional(),
			approvalId: transferApprovalId.optional(),
		}),
	},
	site_export_status: {
		input: z.object({
			operationId: transferOperationId,
			advance: z.boolean().optional(),
		}),
	},
	site_import_analyze: {
		input: z.object({
			operationId: transferOperationId,
			decisions: importDecisions.optional(),
		}),
	},
	site_import_start: {
		input: z.object({
			operationId: transferOperationId,
			packageDigest: transferDigest,
			planDigest: transferDigest,
			approvalId: transferApprovalId.optional(),
		}),
	},
	site_import_status: {
		input: z.object({ operationId: transferOperationId }),
	},
	site_import_resume: {
		input: z.object({ operationId: transferOperationId }),
	},
	site_import_receipt: {
		input: z.object({ operationId: transferOperationId }),
	},
} as const;
