import * as z from "zod";

export const CUSTOMER_PAGE_ENTRY = "tedix:app/customer-page";

/** Settings of one installed customer page app. */
export const CustomerPageConfigSchema = z.strictObject({
	version: z.literal(1),
	sheetOutputId: z
		.uuid()
		.optional()
		.describe("Sheet with one customer per row and a header row."),
});

const CustomerNameSchema = z.string().trim().min(2).max(120);

export const CustomerRecordKindSchema = z.enum([
	"file",
	"task",
	"chat",
	"email",
]);
export type CustomerRecordKind = z.infer<typeof CustomerRecordKindSchema>;

export const CustomerMatchDecisionSchema = z.enum(["confirmed", "removed"]);
export type CustomerMatchDecision = z.infer<typeof CustomerMatchDecisionSchema>;

export const CustomerRecordSchema = z.object({
	kind: CustomerRecordKindSchema,
	id: z.string(),
	title: z.string(),
	excerpt: z.string().nullable(),
	source: z.string().describe("Where this record comes from."),
	at: z.string().nullable(),
	href: z.string().describe("Path that opens the record in Tedix OS."),
	match: z
		.enum(["linked", "confirmed", "possible"])
		.describe(
			"linked: the sheet row points at it. possible: only the name matches. confirmed: a person or agent said the name match is right.",
		),
});
export type CustomerRecord = z.infer<typeof CustomerRecordSchema>;

export const CustomerPageInputSchema = z.strictObject({
	workspaceId: z.uuid(),
	name: CustomerNameSchema.optional().describe(
		"Customer name. Omit to list the sheet's customers.",
	),
	sheetOutputId: z
		.uuid()
		.optional()
		.describe(
			"Sheet holding the contact row. Omit to use the workspace's customer page app.",
		),
	row: z
		.number()
		.int()
		.min(1)
		.optional()
		.describe("Row number as listed in customers, counted below the header."),
});

export const CustomerPageSchema = z.object({
	customers: z.array(z.object({ name: z.string(), row: z.number().int() })),
	name: z.string().nullable(),
	sheet: z
		.object({
			outputId: z.uuid(),
			title: z.string(),
			row: z.number().int().nullable(),
			updatedAt: z.string(),
			href: z.string(),
		})
		.nullable(),
	contact: z.array(z.object({ label: z.string(), value: z.string() })),
	records: z.array(CustomerRecordSchema),
	questions: z.array(
		z.object({
			id: z.string(),
			title: z.string(),
			source: z.string(),
			at: z.string(),
			href: z.string(),
		}),
	),
	notRead: z
		.array(z.string())
		.describe("Sources this caller may not read here, or that did not answer."),
});
export type CustomerPage = z.infer<typeof CustomerPageSchema>;

export const CustomerMatchInputSchema = z.strictObject({
	workspaceId: z.uuid(),
	name: CustomerNameSchema,
	sheetOutputId: z.uuid().optional(),
	row: z.number().int().min(1).optional(),
	kind: CustomerRecordKindSchema,
	id: z.string().min(1).max(100),
	decision: CustomerMatchDecisionSchema,
});
export const CustomerMatchResultSchema = z.object({
	decision: CustomerMatchDecisionSchema.describe(
		"The decision that stands. A match is decided once.",
	),
});
