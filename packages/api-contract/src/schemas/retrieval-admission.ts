import * as z from "zod";

/**
 * A CMS tenant's AI Search upload or query, admitted by apps/api before the
 * CMS runtime sends it. The API resolves the paying organization from the
 * site; the caller never names it.
 */
export const CmsAiSearchAdmissionInputSchema = z.strictObject({
	siteId: z.string().min(1).max(300),
	operation: z.enum(["index", "query"]),
	inputCharacters: z.number().int().nonnegative().max(100_000_000),
});
export type CmsAiSearchAdmissionInput = z.infer<
	typeof CmsAiSearchAdmissionInputSchema
>;

export const CmsAiSearchAdmissionSchema = z.strictObject({
	organizationId: z.string().min(1),
	surface: z.enum(["cms_ai_search_index", "cms_ai_search_query"]),
	model: z.string().min(1),
	payer: z.literal("tedix"),
	executionId: z.uuid().nullable(),
	billingReservationId: z.string().min(1).max(300).nullable(),
});
export type CmsAiSearchAdmission = z.infer<typeof CmsAiSearchAdmissionSchema>;

export const RecordCmsAiSearchUsageInputSchema = z.strictObject({
	admission: CmsAiSearchAdmissionSchema,
	sent: z.boolean(),
	inputCharacters: z.number().int().nonnegative().max(100_000_000),
	callDurationMs: z.number().int().nonnegative().optional(),
});
export type RecordCmsAiSearchUsageInput = z.infer<
	typeof RecordCmsAiSearchUsageInputSchema
>;
