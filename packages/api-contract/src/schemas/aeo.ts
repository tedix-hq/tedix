import * as z from "zod";

export const AeoQueryIntentSchema = z.enum([
	"informational",
	"navigational",
	"commercial",
	"transactional",
	"unknown",
]);

export const AeoProbeOutputSchema = z.strictObject({
	responseText: z.string().min(1),
	intent: AeoQueryIntentSchema,
});
