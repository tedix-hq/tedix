import * as z from "zod";

export const BillingSettlementModeSchema = z.enum([
	"managed",
	"external",
	"disabled",
]);
export type BillingSettlementMode = z.infer<typeof BillingSettlementModeSchema>;
